import {
  DEFAULT_CAPABILITIES,
  SENSOR_KEY_MAX_LENGTH,
  SENSOR_MAX_TOTAL_BYTES,
  type DeviceCapabilities,
  type DeviceDescriptor,
  type DeviceMessage,
  type DeviceToolSpec,
  type HostMessage,
  type LiveDeviceKind,
  type SessionPreferences,
} from "./types.js";

export type DecodeResult<T> = { ok: true; message: T } | { ok: false; error: string };

const DEVICE_KINDS: readonly LiveDeviceKind[] = ["glasses", "audio", "camera", "robot", "sensor", "phone", "desktop", "other"];

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const optStr = (v: unknown) => v === undefined || isStr(v);

class ValidationError extends Error {}

function fail(msg: string): never {
  throw new ValidationError(msg);
}

function parseObject(text: string): Obj {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail("invalid JSON");
  }
  if (!isObj(raw)) fail("message must be a JSON object");
  if (!isStr(raw.type)) fail("message.type must be a string");
  return raw;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function parseToolSpecs(v: unknown): DeviceToolSpec[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) fail("capabilities.deviceTools must be an array");
  return v.map((t, i) => {
    if (!isObj(t) || !isStr(t.name) || !/^[A-Za-z0-9_-]{1,48}$/.test(t.name)) {
      fail(`deviceTools[${i}].name must match [A-Za-z0-9_-]{1,48}`);
    }
    if (!isStr(t.description)) fail(`deviceTools[${i}].description must be a string`);
    if (t.parameters !== undefined && !isObj(t.parameters)) fail(`deviceTools[${i}].parameters must be an object`);
    const spec: DeviceToolSpec = { name: t.name, description: t.description };
    if (t.parameters !== undefined) spec.parameters = t.parameters as Record<string, unknown>;
    return spec;
  });
}

/** Normalise capabilities, filling defaults for omitted booleans. */
export function normalizeCapabilities(v: unknown): DeviceCapabilities {
  if (v === undefined) return { ...DEFAULT_CAPABILITIES };
  if (!isObj(v)) fail("device.capabilities must be an object");
  const caps: DeviceCapabilities = { ...DEFAULT_CAPABILITIES };
  for (const key of ["audioIn", "audioOut", "videoIn", "sensorIn"] as const) {
    const value = v[key];
    if (value === undefined) continue;
    if (!isBool(value)) fail(`capabilities.${key} must be a boolean`);
    caps[key] = value;
  }
  const tools = parseToolSpecs(v.deviceTools);
  if (tools) caps.deviceTools = tools;
  return caps;
}

function parseDevice(v: unknown): DeviceDescriptor | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) fail("device must be an object");
  if (!isStr(v.id) || v.id.length === 0) fail("device.id must be a non-empty string");
  if (!isStr(v.kind) || !DEVICE_KINDS.includes(v.kind as LiveDeviceKind)) {
    fail(`device.kind must be one of ${DEVICE_KINDS.join(", ")}`);
  }
  if (!isStr(v.name)) fail("device.name must be a string");
  return { id: v.id, kind: v.kind as LiveDeviceKind, name: v.name, capabilities: normalizeCapabilities(v.capabilities) };
}

function parsePreferences(v: unknown): SessionPreferences | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) fail("preferences must be an object");
  for (const key of ["provider", "model", "voice", "language"] as const) {
    if (!optStr(v[key])) fail(`preferences.${key} must be a string`);
  }
  if (v.lane !== undefined && !["realtime", "composed", "auto"].includes(v.lane as string)) {
    fail("preferences.lane must be realtime, composed or auto");
  }
  const out: SessionPreferences = {};
  if (isStr(v.provider)) out.provider = v.provider;
  if (isStr(v.model)) out.model = v.model;
  if (isStr(v.voice)) out.voice = v.voice;
  if (isStr(v.language)) out.language = v.language;
  if (v.lane !== undefined) out.lane = v.lane as SessionPreferences["lane"];
  return out;
}

/** Validate a sensor.update payload. Throws on violation (caught by decoders). */
function checkSensor(m: Obj): void {
  if (!isStr(m.key) || m.key.length === 0 || m.key.length > SENSOR_KEY_MAX_LENGTH) {
    fail(`sensor.update.key must be 1-${SENSOR_KEY_MAX_LENGTH} characters`);
  }
  if (!isNum(m.capturedAtMs)) fail("sensor.update.capturedAtMs must be a number");
  if (m.ttlMs !== undefined && (!isNum(m.ttlMs) || m.ttlMs <= 0)) fail("sensor.update.ttlMs must be a positive number");
  if (!isObj(m.data)) fail("sensor.update.data must be an object");
  if (utf8Length(JSON.stringify(m.data)) > SENSOR_MAX_TOTAL_BYTES) fail("sensor.update.data exceeds 16 KB");
}

function decodeDeviceObject(m: Obj): DeviceMessage {
  switch (m.type) {
    case "hello": {
      if (m.protocol !== 1) fail("hello.protocol must be 1");
      const out: DeviceMessage = { type: "hello", protocol: 1 };
      const device = parseDevice(m.device);
      const preferences = parsePreferences(m.preferences);
      if (device) out.device = device;
      if (preferences) out.preferences = preferences;
      return out;
    }
    case "session.start":
    case "session.stop":
    case "interrupt":
      return { type: m.type };
    case "sensor.update": {
      checkSensor(m);
      const out: DeviceMessage = {
        type: "sensor.update",
        key: m.key as string,
        capturedAtMs: m.capturedAtMs as number,
        data: m.data as Record<string, unknown>,
      };
      if (m.ttlMs !== undefined) out.ttlMs = m.ttlMs as number;
      return out;
    }
    case "device.tool_result": {
      if (!isStr(m.callId)) fail("device.tool_result.callId must be a string");
      if (!isBool(m.ok)) fail("device.tool_result.ok must be a boolean");
      if (!optStr(m.error)) fail("device.tool_result.error must be a string");
      const out: DeviceMessage = { type: "device.tool_result", callId: m.callId, ok: m.ok };
      if ("result" in m) out.result = m.result;
      if (isStr(m.error)) out.error = m.error;
      return out;
    }
    case "playback.progress": {
      if (!isNum(m.seq) || !isNum(m.playedMs) || m.playedMs < 0) fail("playback.progress needs numeric seq and playedMs");
      return { type: "playback.progress", seq: m.seq, playedMs: m.playedMs };
    }
    default:
      fail(`unknown device message type: ${String(m.type).slice(0, 40)}`);
  }
}

const STATES = ["ready", "starting", "listening", "thinking", "speaking", "stopped"];
const STAGES = ["vad", "stt", "llm", "tts", "realtime", "tool"];
const STATUSES = ["started", "completed", "aborted", "error", "empty"];

function decodeHostObject(m: Obj): HostMessage {
  switch (m.type) {
    case "state":
      if (!STATES.includes(m.state as string)) fail("state.state is invalid");
      return m as unknown as HostMessage;
    case "session.start":
    case "session.stop":
      return { type: m.type };
    case "pipeline.stage":
      if (!isStr(m.turnId) || !STAGES.includes(m.stage as string) || !STATUSES.includes(m.status as string) || !isNum(m.atMs)) {
        fail("pipeline.stage is invalid");
      }
      return m as unknown as HostMessage;
    case "transcript":
      if (!isStr(m.turnId) || !isStr(m.text) || !isBool(m.final) || (m.role !== "user" && m.role !== "assistant")) {
        fail("transcript is invalid");
      }
      return m as unknown as HostMessage;
    case "playback.flush":
      if (!["barge_in", "interrupt", "stop"].includes(m.reason as string)) fail("playback.flush.reason is invalid");
      if (m.seq !== undefined && !isNum(m.seq)) fail("playback.flush.seq must be a number");
      return m as unknown as HostMessage;
    case "disclosure":
      for (const k of ["framesSent", "imageBytesSent", "audioSecondsSent", "sensorUpdatesSent", "ttsCharsSent"]) {
        if (!isNum(m[k])) fail(`disclosure.${k} must be a number`);
      }
      if (!isStr(m.provider) || !isStr(m.model) || !isStr(m.lane) || !isStr(m.deviceKind)) fail("disclosure labels are invalid");
      if (m.lastFrameAgeMs !== null && !isNum(m.lastFrameAgeMs)) fail("disclosure.lastFrameAgeMs must be a number or null");
      return m as unknown as HostMessage;
    case "device.tool_call":
      if (!isStr(m.callId) || !isStr(m.name) || !isObj(m.arguments)) fail("device.tool_call is invalid");
      return m as unknown as HostMessage;
    case "error":
      if (!isStr(m.code) || !isStr(m.message)) fail("error is invalid");
      return m as unknown as HostMessage;
    default:
      fail(`unknown host message type: ${String(m.type).slice(0, 40)}`);
  }
}

function wrap<T>(fn: () => T): DecodeResult<T> {
  try {
    return { ok: true, message: fn() };
  } catch (err) {
    if (err instanceof ValidationError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Decode a JSON text frame sent by the device peer. Never throws. */
export function decodeDeviceMessage(text: string): DecodeResult<DeviceMessage> {
  return wrap(() => decodeDeviceObject(parseObject(text)));
}

/** Decode a JSON text frame sent by the host peer. Never throws. */
export function decodeHostMessage(text: string): DecodeResult<HostMessage> {
  return wrap(() => decodeHostObject(parseObject(text)));
}

/** Encode any protocol JSON message. Key order follows the object literal. */
export function encodeMessage(message: DeviceMessage | HostMessage): string {
  return JSON.stringify(message);
}

/** Resolve the device descriptor a host should assume for a hello. */
export function resolveDevice(hello: { device?: DeviceDescriptor } | undefined): DeviceDescriptor {
  if (hello?.device) return hello.device;
  return { id: "unknown", kind: "other", name: "Unnamed device", capabilities: { ...DEFAULT_CAPABILITIES } };
}
