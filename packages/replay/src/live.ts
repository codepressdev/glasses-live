import {
  AnthropicVisionAdapter,
  ComposedTurnDriver,
  GeminiLiveDriver,
  GeminiVisionAdapter,
  OpenAICompatibleVisionAdapter,
  OpenAIRealtimeDriver,
  OpenAISpeechTts,
  OpenAITranscribeStt,
  resamplePcm16,
  systemClock,
  type Lane,
  type ModelDriver,
  type SttAdapter,
  type TtsAdapter,
  type VisionLlmAdapter,
} from "@glasses-live/core";
import { nodeWebSocketFactory } from "@glasses-live/bridge";
import type { Fixtures } from "./fixtures.js";
import { PacedMockTts, ReplayStt } from "./mock-composed.js";
import { trackSockets } from "./rigs.js";

export const PROVIDER_CHOICES = ["mock", "openai", "anthropic", "gemini"] as const;
export type ProviderChoice = (typeof PROVIDER_CHOICES)[number];
export type Env = Record<string, string | undefined>;

export type LivePlan =
  | {
      ok: true;
      /** What actually runs, for the report (for example "OpenAI transcribe → Claude → OpenAI speech"). */
      pipeline: string;
      driver: () => ModelDriver;
      openSockets: () => number;
      /** Turn an utterance's words into 16 kHz speech, or null to play the synthetic fixture audio. */
      speech: ((text: string) => Promise<Int16Array>) | null;
    }
  | { ok: false; reason: string };

const geminiKey = (env: Env) => env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;

/**
 * How to run a lane against a real provider with simulated input. Returns
 * `ok: false` with the exact reason (a missing key, or a lane the provider
 * does not offer) so the report says "Could not verify" instead of guessing.
 */
export function planLive(provider: Exclude<ProviderChoice, "mock">, lane: Lane, env: Env, fixtures: Fixtures): LivePlan {
  const openaiKey = env.OPENAI_API_KEY;
  const speech = openaiKey ? (text: string) => synthesizeSpeech(text, openaiKey) : null;
  const sockets = trackSockets(nodeWebSocketFactory);

  if (lane === "realtime") {
    if (provider === "anthropic") return { ok: false, reason: "Anthropic has no native realtime audio API; Claude runs on the composed lane" };
    if (provider === "openai") {
      if (!openaiKey) return { ok: false, reason: "OPENAI_API_KEY is not set" };
      return {
        ok: true,
        pipeline: "OpenAI Realtime (gpt-realtime)",
        driver: () => new OpenAIRealtimeDriver({ apiKey: openaiKey, webSocketFactory: sockets.factory }),
        openSockets: sockets.open,
        speech,
      };
    }
    const gKey = geminiKey(env);
    if (!gKey) return { ok: false, reason: "GEMINI_API_KEY (or GOOGLE_API_KEY) is not set" };
    if (!speech) return { ok: false, reason: "OPENAI_API_KEY is not set, so the spoken questions cannot be synthesised for Gemini Live" };
    return {
      ok: true,
      pipeline: "Gemini Live",
      driver: () => new GeminiLiveDriver({ apiKey: gKey, webSocketFactory: sockets.factory }),
      openSockets: sockets.open,
      speech,
    };
  }

  let llm: () => VisionLlmAdapter;
  let name: string;
  if (provider === "anthropic") {
    const key = env.ANTHROPIC_API_KEY;
    if (!key) return { ok: false, reason: "ANTHROPIC_API_KEY is not set" };
    llm = () => new AnthropicVisionAdapter({ apiKey: key });
    name = "Claude";
  } else if (provider === "gemini") {
    const key = geminiKey(env);
    if (!key) return { ok: false, reason: "GEMINI_API_KEY (or GOOGLE_API_KEY) is not set" };
    llm = () => new GeminiVisionAdapter({ apiKey: key });
    name = "Gemini";
  } else {
    if (!openaiKey) return { ok: false, reason: "OPENAI_API_KEY is not set" };
    llm = () => new OpenAICompatibleVisionAdapter({ provider: "openai", apiKey: openaiKey });
    name = "OpenAI GPT";
  }
  // Real STT and TTS need an OpenAI key; without one the speech stages are simulated and the report says so.
  const stt: () => SttAdapter = openaiKey ? () => new OpenAITranscribeStt({ apiKey: openaiKey }) : () => new ReplayStt(systemClock, fixtures);
  const tts: () => TtsAdapter = openaiKey ? () => new OpenAISpeechTts({ apiKey: openaiKey }) : () => new PacedMockTts(systemClock);
  return {
    ok: true,
    pipeline: openaiKey ? `OpenAI transcribe → ${name} → OpenAI speech` : `simulated STT → ${name} → simulated TTS (OPENAI_API_KEY not set)`,
    driver: () => new ComposedTurnDriver({ stt: stt(), llm: llm(), tts: tts() }),
    openSockets: sockets.open,
    speech,
  };
}

/** Synthesise a spoken question in memory (24 kHz TTS → 16 kHz mic audio). Never written to disk. */
export async function synthesizeSpeech(text: string, apiKey: string): Promise<Int16Array> {
  const tts = new OpenAISpeechTts({ apiKey });
  const parts: Int16Array[] = [];
  for await (const chunk of tts.synthesize({ text, signal: AbortSignal.timeout(30_000) })) parts.push(chunk);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const pcm = new Int16Array(total);
  let o = 0;
  for (const p of parts) {
    pcm.set(p, o);
    o += p.length;
  }
  return resamplePcm16(pcm, tts.sampleRate, 16_000);
}
