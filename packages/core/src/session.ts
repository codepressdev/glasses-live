import {
  FRAME_REFRESH_INTERVAL_MS,
  MIC_SAMPLE_RATE,
  SPEAKER_SAMPLE_RATE,
  type DisclosureCounters,
  type HostMessage,
  type SessionState,
} from "@glasses-live/protocol";
import { Emitter, type AudioFrame, type LiveDeviceAdapter, type LiveDeviceEvent, type Unsubscribe } from "./adapter.js";
import { systemClock, type Clock } from "./clock.js";
import { FramePolicy } from "./frames.js";
import { errorKind, silentLogger, type Logger } from "./logger.js";
import { durationMs, Resampler } from "./pcm.js";
import { SensorStore } from "./sensors.js";
import { ToolRouter, type HostTool, type ToolCall, type ToolResult } from "./tools.js";
import { EnergyVad, type VadOptions } from "./vad.js";
import type { DriverEvent, ModelDriver, TurnContext } from "./drivers/types.js";

export const DEFAULT_INSTRUCTIONS =
  "You are a hands-free voice assistant running on a live device. Keep answers short and conversational, " +
  "because they are spoken aloud. When an image is attached it is the user's current view; " +
  "a note saying [camera paused] means you cannot see right now. " +
  "Use device tools (device__*) to act on the device and app tools (app__*) for everything else.";

export interface LiveDeviceSessionOptions {
  adapter: LiveDeviceAdapter;
  driver: ModelDriver;
  hostTools?: HostTool[];
  instructions?: string;
  voice?: string;
  language?: string;
  clock?: Clock;
  logger?: Logger;
  vad?: VadOptions;
  /** Coalescing window for `disclosure` events. */
  disclosureIntervalMs?: number;
}

export interface TranscriptEntry {
  turnId: string;
  role: "user" | "assistant";
  text: string;
  interrupted: boolean;
}

interface Playback {
  seq: number;
  totalMs: number;
  firstAt: number | null;
  reportedMs: number | null;
  done: boolean;
  flushed: boolean;
}

/**
 * Hosts one conversation between a `LiveDeviceAdapter` and a `ModelDriver`.
 *
 * Owns the capture gate (nothing flows before `start()` or after `stop()`),
 * local VAD and barge-in, the fresh-frame and sensor policies, tool routing,
 * playback tracking and the disclosure counters. It keeps nothing on disk and
 * logs metadata only.
 */
export class LiveDeviceSession {
  readonly adapter: LiveDeviceAdapter;
  readonly driver: ModelDriver;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly frames: FramePolicy;
  private readonly sensors: SensorStore;
  private readonly tools: ToolRouter;
  private readonly vad: EnergyVad;
  private readonly events = new Emitter<HostMessage>();
  private readonly subscriptions: Unsubscribe[] = [];
  private readonly toMic = new Map<number, Resampler>();
  private toDriver: Resampler | null;
  private active = false;
  private starting = false;
  private state: SessionState = "ready";
  private driverState: "listening" | "thinking" | "speaking" = "listening";
  private refreshTimer: unknown = null;
  private disclosureTimer: unknown = null;
  private readonly playback = new Map<number, Playback>();
  private readonly transcript: TranscriptEntry[] = [];
  private counters: DisclosureCounters;
  private dropped = { audio: 0, frames: 0, sensors: 0 };
  private utteranceCounter = 0;
  private utteranceId: string | null = null;

  constructor(private readonly options: LiveDeviceSessionOptions) {
    this.adapter = options.adapter;
    this.driver = options.driver;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? silentLogger;
    const caps = this.adapter.capabilities;
    this.frames = new FramePolicy({ enabled: caps.videoIn, clock: this.clock });
    this.sensors = new SensorStore({ enabled: caps.sensorIn, clock: this.clock });
    const deviceSpecs = this.adapter.listDeviceTools?.() ?? caps.deviceTools ?? [];
    const invoke = this.adapter.invokeDeviceTool?.bind(this.adapter);
    this.tools = new ToolRouter({
      clock: this.clock,
      logger: this.logger,
      hostTools: options.hostTools ?? [],
      ...(invoke && deviceSpecs.length > 0 ? { device: { specs: deviceSpecs, invoke } } : {}),
    });
    this.vad = new EnergyVad({ sampleRate: MIC_SAMPLE_RATE, ...options.vad });
    this.toDriver =
      this.driver.inputSampleRate === MIC_SAMPLE_RATE ? null : new Resampler(MIC_SAMPLE_RATE, this.driver.inputSampleRate);
    this.counters = {
      provider: this.driver.provider,
      model: this.driver.model,
      lane: this.driver.lane,
      deviceKind: this.adapter.kind,
      framesSent: 0,
      imageBytesSent: 0,
      audioSecondsSent: 0,
      sensorUpdatesSent: 0,
      ttsCharsSent: 0,
      lastFrameAgeMs: null,
    };
    this.subscribe();
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentState(): SessionState {
    return this.state;
  }

  /** Number of packets dropped by the capture gate (outside an active session). */
  get droppedCounts(): Readonly<{ audio: number; frames: number; sensors: number }> {
    return { ...this.dropped };
  }

  onEvent(listener: (message: HostMessage) => void): Unsubscribe {
    return this.events.on(listener);
  }

  getDisclosure(): DisclosureCounters {
    return { ...this.counters, audioSecondsSent: round3(this.counters.audioSecondsSent) };
  }

  getTranscript(): readonly TranscriptEntry[] {
    return this.transcript;
  }

  toolSpecs() {
    return this.tools.specs();
  }

  async connect(): Promise<void> {
    await this.adapter.connect();
  }

  async start(): Promise<void> {
    if (this.active || this.starting) return;
    this.starting = true;
    this.setState("starting");
    try {
      await this.adapter.startSession();
      await this.driver.start({
        emit: (e) => this.onDriverEvent(e),
        callTool: (call) => this.callTool(call),
        tools: this.tools.specs(),
        instructions: this.options.instructions ?? DEFAULT_INSTRUCTIONS,
        audioOut: this.adapter.capabilities.audioOut,
        clock: this.clock,
        logger: this.logger,
        ...(this.options.voice ? { voice: this.options.voice } : {}),
        ...(this.options.language ? { language: this.options.language } : {}),
      });
      this.active = true;
      this.logger.info("session.started", {
        lane: this.driver.lane,
        provider: this.driver.provider,
        deviceKind: this.adapter.kind,
        tools: this.tools.size,
      });
      this.setState("listening");
      this.emitDisclosure();
    } catch (err) {
      this.logger.error("session.start_failed", { error: errorKind(err) });
      this.emit({ type: "error", code: "start_failed", message: "Session could not start", fatal: true });
      await this.adapter.stopSession().catch(() => {});
      this.setState("stopped");
      throw err;
    } finally {
      this.starting = false;
    }
  }

  async stop(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    this.stopRefresh();
    this.vad.reset();
    this.utteranceId = null;
    this.adapter.flushAudio?.({ reason: "stop" });
    this.playback.clear();
    this.frames.reset();
    this.sensors.clear();
    await Promise.allSettled([this.driver.stop(), this.adapter.stopSession()]);
    this.logger.info("session.stopped", { dropped: this.dropped.audio + this.dropped.frames + this.dropped.sensors });
    this.setState("stopped");
    this.emitDisclosure();
  }

  /** Stop and release adapter listeners. */
  async dispose(): Promise<void> {
    await this.stop();
    for (const u of this.subscriptions.splice(0)) u();
    if (this.disclosureTimer !== null) this.clock.clearTimeout(this.disclosureTimer);
    this.disclosureTimer = null;
    await this.adapter.disconnect().catch(() => {});
  }

  /**
   * Manual interrupt (for example an on-screen button). Unlike automatic
   * barge-in it stops any reply in progress, including one still being
   * transcribed or generated.
   */
  interrupt(): void {
    if (this.active) this.bargeIn("interrupt");
  }

  /** True while the local VAD hears the user (an utterance is being captured). */
  get isUserSpeaking(): boolean {
    return this.active && this.vad.isSpeaking;
  }

  /**
   * Ends the utterance being captured now and sends it as a turn: a "Send now"
   * escape hatch for noisy rooms where the VAD would keep listening. Returns
   * false when no utterance is in progress.
   */
  flushUtterance(): boolean {
    if (!this.active) return false;
    const ev = this.vad.forceEnd();
    if (!ev) return false;
    this.logger.info("session.utterance_flushed", {});
    this.onSpeechEnded();
    return true;
  }

  // -------------------------------------------------------------------------
  // Adapter input
  // -------------------------------------------------------------------------

  private subscribe(): void {
    const a = this.adapter;
    if (a.onAudioFrame) this.subscriptions.push(a.onAudioFrame((f) => this.onAudio(f)));
    if (a.onVideoFrame) {
      this.subscriptions.push(
        a.onVideoFrame((f) => {
          if (!this.active) return void this.dropped.frames++;
          this.frames.onFrame(f);
        }),
      );
    }
    if (a.onSensorUpdate) {
      this.subscriptions.push(
        a.onSensorUpdate((u) => {
          if (!this.active) return void this.dropped.sensors++;
          this.sensors.update(u);
        }),
      );
    }
    this.subscriptions.push(a.onEvent((e) => this.onAdapterEvent(e)));
  }

  private onAdapterEvent(e: LiveDeviceEvent): void {
    switch (e.type) {
      case "playback.progress": {
        const p = this.playback.get(e.seq);
        if (p) p.reportedMs = Math.min(e.playedMs, p.totalMs);
        return;
      }
      case "interrupt":
        this.interrupt();
        return;
      case "session.start.requested":
        void this.start().catch(() => {});
        return;
      case "session.stop.requested":
      case "disconnected":
        void this.stop();
        return;
      case "error":
        this.logger.warn("device.error", { code: e.code });
        return;
      case "connected":
        return;
    }
  }

  private onAudio(frame: AudioFrame): void {
    if (!this.active || !this.adapter.capabilities.audioIn) {
      this.dropped.audio++;
      return;
    }
    let pcm = frame.pcm;
    if (frame.sampleRate !== MIC_SAMPLE_RATE) {
      let r = this.toMic.get(frame.sampleRate);
      if (!r) this.toMic.set(frame.sampleRate, (r = new Resampler(frame.sampleRate, MIC_SAMPLE_RATE)));
      pcm = r.process(pcm);
    }
    // VAD first so barge-in flushes playback before this chunk reaches the model.
    for (const ev of this.vad.process(pcm)) {
      if (ev.type === "speech_started") this.onSpeechStarted();
      else this.onSpeechEnded();
    }
    if (!this.active) return;
    this.driver.sendAudio(this.toDriver ? this.toDriver.process(pcm) : pcm);
  }

  private onSpeechStarted(): void {
    // Automatic barge-in only while the assistant is audibly answering. A mic
    // spike while a turn is still being transcribed or generated must not
    // abort it; `interrupt()` remains the way to cancel those.
    if (this.isAssistantSpeaking()) this.bargeIn("barge_in");
    this.utteranceId = `utterance-${++this.utteranceCounter}`;
    this.emit({ type: "pipeline.stage", turnId: this.utteranceId, stage: "vad", status: "started", atMs: this.clock.now() });
    this.driver.speechStarted();
    const visual = this.frames.onSpeechStart();
    const sensors = this.adapter.capabilities.sensorIn ? this.sensors.snapshot() : undefined;
    const context: TurnContext = { images: visual.images, notes: visual.notes };
    if (sensors) context.sensorsText = `[device sensors] ${JSON.stringify(sensors)}`;
    this.sendContext(context, sensors ? Object.keys(sensors).length : 0);
    this.stopRefresh();
    if (this.frames.enabled) this.scheduleRefresh();
  }

  private onSpeechEnded(): void {
    this.stopRefresh();
    if (this.utteranceId) {
      this.emit({ type: "pipeline.stage", turnId: this.utteranceId, stage: "vad", status: "completed", atMs: this.clock.now() });
      this.utteranceId = null;
    }
    this.driver.speechEnded();
  }

  private scheduleRefresh(): void {
    this.refreshTimer = this.clock.setTimeout(() => {
      this.refreshTimer = null;
      if (!this.active || !this.vad.isSpeaking) return;
      this.sendContext(this.frames.refresh(), 0);
      this.scheduleRefresh();
    }, FRAME_REFRESH_INTERVAL_MS);
  }

  private stopRefresh(): void {
    if (this.refreshTimer !== null) this.clock.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private sendContext(context: TurnContext, sensorEntries: number): void {
    if (context.images.length === 0 && context.notes.length === 0 && !context.sensorsText) return;
    for (const img of context.images) {
      this.counters.framesSent++;
      this.counters.imageBytesSent += img.jpeg.length;
      this.counters.lastFrameAgeMs = Math.round(img.ageMs);
    }
    this.counters.sensorUpdatesSent += sensorEntries;
    this.driver.addContext(context);
    this.scheduleDisclosure();
  }

  // -------------------------------------------------------------------------
  // Playback and barge-in
  // -------------------------------------------------------------------------

  private playedMs(p: Playback): number {
    if (p.reportedMs !== null) return p.reportedMs;
    if (p.firstAt === null) return 0;
    return Math.min(p.totalMs, this.clock.now() - p.firstAt);
  }

  private hasAudiblePlayback(): boolean {
    for (const p of this.playback.values()) if (!p.flushed && this.playedMs(p) < p.totalMs) return true;
    return false;
  }

  /** The assistant is speaking: reply audio is being produced or is still playing. */
  private isAssistantSpeaking(): boolean {
    return this.driverState === "speaking" || this.hasAudiblePlayback();
  }

  /** Any reply in progress, including one still being transcribed or generated. */
  private isResponding(): boolean {
    return this.driverState !== "listening" || this.hasAudiblePlayback();
  }

  private bargeIn(reason: "barge_in" | "interrupt"): void {
    let latest: Playback | null = null;
    for (const p of this.playback.values()) if (!p.flushed && (!latest || p.seq > latest.seq)) latest = p;
    const seq = latest?.seq;
    const playedMs = latest ? this.playedMs(latest) : 0;
    for (const p of this.playback.values()) p.flushed = true;
    const flushInfo = seq === undefined ? { reason } : { seq, reason };
    this.adapter.flushAudio?.(flushInfo);
    this.emit({ type: "playback.flush", ...flushInfo });
    this.logger.info("session.barge_in", { reason, playedMs: Math.round(playedMs) });
    this.driver.interrupt({ responseSeq: seq ?? -1, playedMs });
    this.driverState = "listening";
    this.setState("listening");
  }

  // -------------------------------------------------------------------------
  // Driver output
  // -------------------------------------------------------------------------

  private onDriverEvent(e: DriverEvent): void {
    if (!this.active && e.type !== "error" && e.type !== "transcript") return;
    switch (e.type) {
      case "state":
        this.driverState = e.state;
        this.setState(e.state);
        return;
      case "stage":
        this.emit({ type: "pipeline.stage", turnId: e.turnId, stage: e.stage, status: e.status, atMs: this.clock.now() });
        return;
      case "transcript":
        if (e.final) {
          this.transcript.push({ turnId: e.turnId, role: e.role, text: e.text, interrupted: e.interrupted ?? false });
        }
        this.emit({
          type: "transcript",
          turnId: e.turnId,
          role: e.role,
          text: e.text,
          final: e.final,
          ...(e.interrupted ? { interrupted: true } : {}),
        });
        return;
      case "audio": {
        let p = this.playback.get(e.responseSeq);
        if (!p) {
          p = { seq: e.responseSeq, totalMs: 0, firstAt: null, reportedMs: null, done: false, flushed: false };
          this.playback.set(e.responseSeq, p);
          for (const seq of this.playback.keys()) if (seq < e.responseSeq - 4) this.playback.delete(seq);
        }
        if (p.flushed || !this.adapter.capabilities.audioOut) return;
        if (p.firstAt === null) p.firstAt = this.clock.now();
        p.totalMs += durationMs(e.pcm.length, SPEAKER_SAMPLE_RATE);
        this.adapter.pushAudio?.({ pcm: e.pcm, sampleRate: SPEAKER_SAMPLE_RATE, seq: e.responseSeq });
        return;
      }
      case "response.done": {
        const p = this.playback.get(e.responseSeq);
        if (p) p.done = true;
        return;
      }
      case "usage":
        if (e.audioMs) this.counters.audioSecondsSent += e.audioMs / 1000;
        if (e.ttsChars) this.counters.ttsCharsSent += e.ttsChars;
        this.scheduleDisclosure();
        return;
      case "speech_started":
        // Provider VAD heard speech; local VAD normally beat it, but cover devices with their own mic pipeline.
        if (!this.vad.isSpeaking && this.isResponding()) this.bargeIn("barge_in");
        return;
      case "error":
        this.logger.warn("driver.error", { code: e.code, fatal: e.fatal ?? false });
        this.emit({ type: "error", code: e.code, message: e.message, ...(e.fatal ? { fatal: true } : {}) });
        if (e.fatal) void this.stop();
        return;
    }
  }

  private async callTool(call: ToolCall): Promise<ToolResult> {
    const turnId = `tool-${call.callId}`;
    this.emit({ type: "pipeline.stage", turnId, stage: "tool", status: "started", atMs: this.clock.now() });
    const result = await this.tools.call(call);
    this.emit({
      type: "pipeline.stage",
      turnId,
      stage: "tool",
      status: result.ok ? "completed" : "error",
      atMs: this.clock.now(),
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // Outbound status
  // -------------------------------------------------------------------------

  private setState(state: SessionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit({
      type: "state",
      state,
      lane: this.driver.lane,
      provider: this.driver.provider,
      model: this.driver.model,
    });
  }

  private scheduleDisclosure(): void {
    if (this.disclosureTimer !== null) return;
    this.disclosureTimer = this.clock.setTimeout(() => {
      this.disclosureTimer = null;
      this.emitDisclosure();
    }, this.options.disclosureIntervalMs ?? 250);
  }

  private emitDisclosure(): void {
    if (this.disclosureTimer !== null) this.clock.clearTimeout(this.disclosureTimer);
    this.disclosureTimer = null;
    this.emit({ type: "disclosure", ...this.getDisclosure() });
  }

  private emit(message: HostMessage): void {
    if (message.type !== "playback.flush") this.adapter.notify?.(message);
    this.events.emit(message);
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
