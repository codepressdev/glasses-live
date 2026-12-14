import {
  AnthropicVisionAdapter,
  ComposedTurnDriver,
  GeminiLiveDriver,
  GeminiVisionAdapter,
  HttpCallbackStt,
  MockSttAdapter,
  MockTtsAdapter,
  MockVisionLlmAdapter,
  OpenAICompatibleVisionAdapter,
  OpenAIRealtimeDriver,
  OpenAISpeechTts,
  OpenAITranscribeStt,
  type DeviceCapabilities,
  type FetchLike,
  type ModelDriver,
  type SessionPreferences,
  type SttAdapter,
  type TtsAdapter,
  type VisionLlmAdapter,
  type WebSocketFactory,
} from "@glasses-live/core";

export const PROVIDERS = [
  "openai-realtime",
  "gemini-live",
  "anthropic",
  "gemini",
  "openai",
  "xai",
  "openrouter",
  "openai-compatible",
  "mock",
] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export type Env = Record<string, string | undefined>;

export interface DriverDeps {
  webSocketFactory?: WebSocketFactory;
  fetch?: FetchLike;
}

export class ProviderConfigError extends Error {
  override readonly name = "ProviderConfigError";
}

const geminiKey = (env: Env) => env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;

/** Which providers have the keys they need. */
export function configuredProviders(env: Env, mock = false): ProviderId[] {
  if (mock) return ["mock"];
  const out: ProviderId[] = [];
  const speech = hasComposedSpeech(env);
  if (env.OPENAI_API_KEY) out.push("openai-realtime");
  if (geminiKey(env)) out.push("gemini-live");
  if (env.ANTHROPIC_API_KEY && speech) out.push("anthropic");
  if (geminiKey(env) && speech) out.push("gemini");
  if (env.OPENAI_API_KEY && speech) out.push("openai");
  if (env.XAI_API_KEY && speech) out.push("xai");
  if (env.OPENROUTER_API_KEY && speech) out.push("openrouter");
  if (env.OPENAI_COMPATIBLE_BASE_URL && env.OPENAI_COMPATIBLE_MODEL && speech) out.push("openai-compatible");
  return out;
}

function hasComposedSpeech(env: Env): boolean {
  const stt = env.GLASSES_LIVE_STT ?? (env.OPENAI_API_KEY ? "openai" : env.GLASSES_LIVE_STT_URL ? "http" : "");
  return stt === "mock" || (stt === "openai" && !!env.OPENAI_API_KEY) || (stt === "http" && !!env.GLASSES_LIVE_STT_URL);
}

/** Apply the lane preference: `openai`/`gemini` have realtime variants. */
export function applyLane(provider: ProviderId, lane: SessionPreferences["lane"]): ProviderId {
  if (lane === "realtime") {
    if (provider === "openai") return "openai-realtime";
    if (provider === "gemini") return "gemini-live";
  }
  if (lane === "composed") {
    if (provider === "openai-realtime") return "openai";
    if (provider === "gemini-live") return "gemini";
  }
  return provider;
}

export interface ResolvedProvider {
  provider: ProviderId;
  model?: string;
}

/**
 * Pick the provider for a session: the device's preference when the bridge
 * has keys for it, else `GLASSES_LIVE_PROVIDER`, else the first configured one.
 * Devices never supply keys.
 */
export function resolveProvider(env: Env, prefs: SessionPreferences | undefined, mock = false): ResolvedProvider {
  const available = configuredProviders(env, mock);
  if (available.length === 0) {
    throw new ProviderConfigError("No provider is configured. Set an API key (see `glasses-live-bridge --help`) or run with --mock.");
  }
  const lane = prefs?.lane ?? (env.GLASSES_LIVE_LANE as SessionPreferences["lane"] | undefined);
  const candidates = [prefs?.provider, env.GLASSES_LIVE_PROVIDER]
    .filter((p): p is string => !!p)
    .map((p) => applyLane(p as ProviderId, lane));
  let provider = candidates.find((p) => available.includes(p));
  if (!provider) {
    if (prefs?.provider && !mock) throw new ProviderConfigError(`Provider ${prefs.provider} is not configured on this bridge.`);
    provider = available.find((p) => applyLane(p, lane) === p) ?? available[0]!;
  }
  const model = (prefs?.provider && applyLane(prefs.provider as ProviderId, lane) === provider ? prefs.model : undefined) ?? env.GLASSES_LIVE_MODEL;
  return model ? { provider, model } : { provider };
}

function sttFromEnv(env: Env, deps: DriverDeps, mock: boolean): SttAdapter {
  const kind = mock ? "mock" : (env.GLASSES_LIVE_STT ?? (env.OPENAI_API_KEY ? "openai" : "http"));
  if (kind === "mock") return new MockSttAdapter({ transcripts: ({ index }) => `Mock transcript ${index + 1}.` });
  if (kind === "http") {
    if (!env.GLASSES_LIVE_STT_URL) throw new ProviderConfigError("GLASSES_LIVE_STT_URL is required for http STT");
    const token = env.GLASSES_LIVE_STT_TOKEN;
    return new HttpCallbackStt({
      url: env.GLASSES_LIVE_STT_URL,
      ...(token ? { getHeaders: () => ({ authorization: `Bearer ${token}` }) } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  }
  return new OpenAITranscribeStt({
    apiKey: env.OPENAI_API_KEY ?? "",
    ...(env.GLASSES_LIVE_STT_MODEL ? { model: env.GLASSES_LIVE_STT_MODEL } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}

function ttsFromEnv(env: Env, deps: DriverDeps, mock: boolean): TtsAdapter | undefined {
  const kind = mock ? "mock" : (env.GLASSES_LIVE_TTS ?? (env.OPENAI_API_KEY ? "openai" : "none"));
  if (kind === "mock") return new MockTtsAdapter({ msPerChar: 55 });
  if (kind === "none") return undefined;
  return new OpenAISpeechTts({
    apiKey: env.OPENAI_API_KEY ?? "",
    ...(env.GLASSES_LIVE_TTS_MODEL ? { model: env.GLASSES_LIVE_TTS_MODEL } : {}),
    ...(env.GLASSES_LIVE_VOICE ? { voice: env.GLASSES_LIVE_VOICE } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}

/** Reply for `--mock`: describes what the model was given, without echoing any of it. */
export function mockReply(): MockVisionLlmAdapter {
  return new MockVisionLlmAdapter({
    provider: "mock",
    model: "mock-vision",
    reply: (req) => {
      const last = [...req.messages].reverse().find((m) => m.role === "user");
      const parts = last && last.role === "user" ? last.parts : [];
      const images = parts.filter((p) => p.type === "image").length;
      const paused = parts.some((p) => p.type === "text" && p.text === "[camera paused]");
      const sensors = parts.some((p) => p.type === "text" && p.text.startsWith("[device sensors]"));
      const sight = images > 0 ? `I can see ${images} fresh frame${images > 1 ? "s" : ""}.` : paused ? "Your camera looks paused." : "I have no camera view.";
      return `This is the mock bridge. ${sight}${sensors ? " I also received your sensor readings." : ""} Everything is working.`;
    },
  });
}

export function createDriver(
  env: Env,
  resolved: ResolvedProvider,
  capabilities: DeviceCapabilities,
  deps: DriverDeps = {},
): ModelDriver {
  const { provider, model } = resolved;
  const fetchDep = deps.fetch ? { fetch: deps.fetch } : {};
  const wsDep = deps.webSocketFactory ? { webSocketFactory: deps.webSocketFactory } : {};
  const withModel = model ? { model } : {};
  switch (provider) {
    case "openai-realtime":
      return new OpenAIRealtimeDriver({ apiKey: env.OPENAI_API_KEY ?? "", ...withModel, ...wsDep });
    case "gemini-live":
      return new GeminiLiveDriver({ apiKey: geminiKey(env) ?? "", ...withModel, ...wsDep });
    default:
      break;
  }
  const mock = provider === "mock";
  let llm: VisionLlmAdapter;
  switch (provider) {
    case "mock":
      llm = mockReply();
      break;
    case "anthropic":
      llm = new AnthropicVisionAdapter({ apiKey: env.ANTHROPIC_API_KEY ?? "", ...withModel, ...fetchDep });
      break;
    case "gemini":
      llm = new GeminiVisionAdapter({ apiKey: geminiKey(env) ?? "", ...withModel, ...fetchDep });
      break;
    case "openai":
    case "xai":
    case "openrouter": {
      const apiKey = { openai: env.OPENAI_API_KEY, xai: env.XAI_API_KEY, openrouter: env.OPENROUTER_API_KEY }[provider];
      llm = new OpenAICompatibleVisionAdapter({ provider, apiKey: apiKey ?? "", ...withModel, ...fetchDep });
      break;
    }
    case "openai-compatible":
      llm = new OpenAICompatibleVisionAdapter({
        provider: env.OPENAI_COMPATIBLE_LABEL ?? "openai-compatible",
        baseUrl: env.OPENAI_COMPATIBLE_BASE_URL ?? "",
        apiKey: env.OPENAI_COMPATIBLE_API_KEY ?? "",
        model: model ?? env.OPENAI_COMPATIBLE_MODEL ?? "",
        ...fetchDep,
      });
      break;
  }
  const tts = capabilities.audioOut ? ttsFromEnv(env, deps, mock) : undefined;
  if (capabilities.audioOut && !tts) {
    throw new ProviderConfigError("This device plays audio but no TTS is configured (set OPENAI_API_KEY or GLASSES_LIVE_TTS).");
  }
  return new ComposedTurnDriver({ stt: sttFromEnv(env, deps, mock), llm, ...(tts ? { tts } : {}) });
}
