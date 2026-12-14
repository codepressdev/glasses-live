import type { Lane, PipelineStageName, PipelineStageStatus } from "@glasses-live/protocol";
import type { Clock } from "../clock.js";
import type { AttachedImage } from "../frames.js";
import type { Logger } from "../logger.js";
import type { ToolCall, ToolResult, ToolSpec } from "../tools.js";

/** Extra context gathered while the user speaks: fresh frames, notes and sensor state. */
export interface TurnContext {
  images: AttachedImage[];
  notes: string[];
  sensorsText?: string;
}

export type DriverState = "listening" | "thinking" | "speaking";

export type DriverEvent =
  | { type: "state"; state: DriverState }
  | { type: "stage"; turnId: string; stage: PipelineStageName; status: PipelineStageStatus }
  | { type: "transcript"; turnId: string; role: "user" | "assistant"; text: string; final: boolean; interrupted?: boolean }
  /** Reply audio, PCM16 mono at 24 kHz. */
  | { type: "audio"; responseSeq: number; pcm: Int16Array }
  | { type: "response.done"; responseSeq: number }
  /** Exact amounts that left the device for a provider. */
  | { type: "usage"; audioMs?: number; ttsChars?: number }
  /** Provider-side VAD heard the user (Realtime lanes). */
  | { type: "speech_started" }
  | { type: "error"; code: string; message: string; fatal?: boolean };

export interface DriverContext {
  emit(event: DriverEvent): void;
  callTool(call: ToolCall): Promise<ToolResult>;
  tools: ToolSpec[];
  instructions: string;
  voice?: string;
  language?: string;
  /** When false no TTS / audio output is produced; replies are text only. */
  audioOut: boolean;
  clock: Clock;
  logger: Logger;
}

export interface InterruptInfo {
  responseSeq: number;
  /** Milliseconds of that response's audio the user actually heard. */
  playedMs: number;
}

export interface ModelDriver {
  readonly lane: Lane;
  readonly provider: string;
  readonly model: string;
  /** Sample rate `sendAudio` expects (16 kHz or 24 kHz). */
  readonly inputSampleRate: number;

  start(context: DriverContext): Promise<void>;
  stop(): Promise<void>;
  sendAudio(pcm: Int16Array): void;
  speechStarted(): void;
  speechEnded(): void;
  addContext(context: TurnContext): void;
  /** Barge-in: stop the current reply and keep only what was heard. */
  interrupt(info: InterruptInfo): void;
}
