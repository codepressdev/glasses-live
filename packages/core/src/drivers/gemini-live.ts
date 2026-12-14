import { MIC_SAMPLE_RATE, SPEAKER_SAMPLE_RATE } from "@glasses-live/protocol";
import { heardPrefix } from "../chunker.js";
import { errorKind } from "../logger.js";
import { base64ToBytes, bytesToBase64, bytesToPcm16, durationMs, pcm16ToBytes, Resampler } from "../pcm.js";
import { parseToolArguments } from "../tools.js";
import {
  defaultWebSocketFactory,
  messageData,
  WS_OPEN,
  type WebSocketFactory,
  type WebSocketLike,
} from "../websocket.js";
import type { DriverContext, InterruptInfo, ModelDriver, TurnContext } from "./types.js";

export interface GeminiLiveDriverOptions {
  /** Long-lived key (server/bridge use only). */
  apiKey?: string;
  /** Short-lived auth token minted by a backend (phone use). Called on every start. */
  ephemeralToken?: string | (() => Promise<string>);
  model?: string;
  url?: string;
  webSocketFactory?: WebSocketFactory;
  /** Sliding-window context compression (on by default). */
  slidingWindow?: boolean;
}

interface Turn {
  id: string;
  seq: number;
  text: string;
  audioMs: number;
  interrupted: boolean;
}

type Json = Record<string, unknown>;

const HOST = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage";

/**
 * Lane A driver for the Gemini Live API (`BidiGenerateContent`): 16 kHz PCM
 * in, 24 kHz PCM out, JPEG frames as realtime video input, function tools,
 * server barge-in and sliding-window context compression so long sessions
 * keep running.
 */
export class GeminiLiveDriver implements ModelDriver {
  readonly lane = "realtime" as const;
  readonly provider = "gemini-live";
  readonly model: string;
  readonly inputSampleRate = MIC_SAMPLE_RATE;

  private ctx: DriverContext | null = null;
  private socket: WebSocketLike | null = null;
  private inbox: Promise<void> = Promise.resolve();
  private turn: Turn | null = null;
  private seq = 0;
  private userText = "";
  private stopping = false;
  private outputRate = SPEAKER_SAMPLE_RATE;
  private toSpeaker: Resampler | null = null;
  private setupDone: (() => void) | null = null;

  constructor(private readonly options: GeminiLiveDriverOptions) {
    this.model = options.model ?? "gemini-2.5-flash-native-audio-preview-09-2025";
  }

  async start(ctx: DriverContext): Promise<void> {
    this.ctx = ctx;
    this.stopping = false;
    const token =
      typeof this.options.ephemeralToken === "function" ? await this.options.ephemeralToken() : this.options.ephemeralToken;
    let url = this.options.url;
    if (!url) {
      if (token) {
        url = `${HOST}.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(token)}`;
      } else if (this.options.apiKey) {
        url = `${HOST}.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(this.options.apiKey)}`;
      } else {
        throw new Error("Gemini Live needs apiKey or ephemeralToken");
      }
    }
    const socket = (this.options.webSocketFactory ?? defaultWebSocketFactory)(url, {});
    this.socket = socket;
    socket.onmessage = (ev) => {
      this.inbox = this.inbox
        .then(async () => {
          const data = await messageData(ev.data);
          this.handle(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Json);
        })
        .catch((err: unknown) => ctx.logger.warn("gemini_live.bad_event", { error: errorKind(err) }));
    };
    socket.onclose = (ev) => {
      if (!this.stopping) {
        ctx.emit({ type: "error", code: "provider_closed", message: `Live connection closed (${ev.code ?? "?"})`, fatal: true });
      }
    };
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("Gemini Live connection failed"));
    });
    socket.onerror = () => ctx.logger.warn("gemini_live.socket_error");
    const ready = new Promise<void>((resolve) => (this.setupDone = resolve));
    this.send({ setup: this.setupMessage(ctx) });
    await ready;
    ctx.logger.info("gemini_live.connected", { model: this.model });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.socket?.close(1000, "session stopped");
    this.socket = null;
    this.turn = null;
  }

  sendAudio(pcm: Int16Array): void {
    if (pcm.length === 0) return;
    const sent = this.send({
      realtimeInput: { audio: { data: bytesToBase64(pcm16ToBytes(pcm)), mimeType: `audio/pcm;rate=${MIC_SAMPLE_RATE}` } },
    });
    if (sent) this.ctx?.emit({ type: "usage", audioMs: durationMs(pcm.length, MIC_SAMPLE_RATE) });
  }

  speechStarted(): void {}
  speechEnded(): void {}

  addContext(context: TurnContext): void {
    for (const image of context.images) {
      this.send({ realtimeInput: { video: { data: bytesToBase64(image.jpeg), mimeType: "image/jpeg" } } });
    }
    const texts = [...context.notes];
    if (context.sensorsText) texts.push(context.sensorsText);
    if (texts.length > 0) {
      this.send({ clientContent: { turns: [{ role: "user", parts: texts.map((text) => ({ text })) }], turnComplete: false } });
    }
  }

  interrupt(info: InterruptInfo): void {
    const t = this.turn;
    if (!t || t.interrupted) return;
    t.interrupted = true;
    this.ctx?.emit({
      type: "transcript",
      turnId: t.id,
      role: "assistant",
      text: heardPrefix(t.text, info.playedMs, t.audioMs),
      final: true,
      interrupted: true,
    });
    this.ctx?.emit({ type: "response.done", responseSeq: t.seq });
    this.ctx?.emit({ type: "state", state: "listening" });
  }

  // -------------------------------------------------------------------------

  private setupMessage(ctx: DriverContext): Json {
    const generationConfig: Json = { responseModalities: [ctx.audioOut ? "AUDIO" : "TEXT"] };
    if (ctx.voice) generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: ctx.voice } } };
    const setup: Json = {
      model: this.model.startsWith("models/") ? this.model : `models/${this.model}`,
      generationConfig,
      systemInstruction: { parts: [{ text: ctx.instructions }] },
      inputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false } },
    };
    if (ctx.audioOut) setup.outputAudioTranscription = {};
    if (this.options.slidingWindow !== false) setup.contextWindowCompression = { slidingWindow: {} };
    if (ctx.tools.length > 0) {
      setup.tools = [
        { functionDeclarations: ctx.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) },
      ];
    }
    return setup;
  }

  private send(msg: Json): boolean {
    const s = this.socket;
    if (!s || s.readyState !== WS_OPEN) return false;
    s.send(JSON.stringify(msg));
    return true;
  }

  private ensureTurn(): Turn {
    if (!this.turn) {
      this.seq++;
      this.turn = { id: `gemini-turn-${this.seq}`, seq: this.seq, text: "", audioMs: 0, interrupted: false };
      this.flushUserTranscript();
      this.ctx?.emit({ type: "stage", turnId: this.turn.id, stage: "realtime", status: "started" });
      this.ctx?.emit({ type: "state", state: "thinking" });
    }
    return this.turn;
  }

  private flushUserTranscript(): void {
    const text = this.userText.trim();
    this.userText = "";
    if (text) this.ctx?.emit({ type: "transcript", turnId: `gemini-user-${this.seq}`, role: "user", text, final: true });
  }

  private handle(msg: Json): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (msg.setupComplete !== undefined) {
      this.setupDone?.();
      this.setupDone = null;
      return;
    }
    const content = msg.serverContent as Json | undefined;
    if (content) {
      const input = content.inputTranscription as Json | undefined;
      if (input?.text) this.userText += String(input.text);
      if (content.interrupted === true) {
        // Provider VAD heard the user over the reply; the session decides on the flush.
        ctx.emit({ type: "speech_started" });
      }
      const modelTurn = content.modelTurn as Json | undefined;
      for (const part of (modelTurn?.parts as Json[] | undefined) ?? []) {
        const t = this.ensureTurn();
        if (t.interrupted) continue;
        const inline = part.inlineData as Json | undefined;
        if (inline && typeof inline.data === "string" && String(inline.mimeType ?? "").startsWith("audio/pcm")) {
          this.emitAudio(t, inline.data, String(inline.mimeType));
        } else if (typeof part.text === "string" && !ctx.audioOut) {
          t.text += part.text;
          ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: t.text, final: false });
        }
      }
      const output = content.outputTranscription as Json | undefined;
      if (output?.text) {
        const t = this.ensureTurn();
        if (!t.interrupted) {
          t.text += String(output.text);
          ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: t.text, final: false });
        }
      }
      if (content.turnComplete === true) this.finishTurn();
      return;
    }
    const toolCall = msg.toolCall as Json | undefined;
    if (toolCall) {
      void this.runTools((toolCall.functionCalls as Json[] | undefined) ?? []);
      return;
    }
    if (msg.goAway !== undefined) {
      ctx.emit({ type: "error", code: "provider_go_away", message: "Live session will end soon" });
    }
  }

  private emitAudio(t: Turn, b64: string, mimeType: string): void {
    const rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] ?? SPEAKER_SAMPLE_RATE);
    if (rate !== this.outputRate) {
      this.outputRate = rate;
      this.toSpeaker = rate === SPEAKER_SAMPLE_RATE ? null : new Resampler(rate, SPEAKER_SAMPLE_RATE);
    }
    let pcm = bytesToPcm16(base64ToBytes(b64));
    if (this.toSpeaker) pcm = this.toSpeaker.process(pcm);
    if (t.audioMs === 0) this.ctx?.emit({ type: "state", state: "speaking" });
    t.audioMs += durationMs(pcm.length, SPEAKER_SAMPLE_RATE);
    this.ctx?.emit({ type: "audio", responseSeq: t.seq, pcm });
  }

  private finishTurn(): void {
    const t = this.turn;
    this.turn = null;
    this.flushUserTranscript();
    if (!t || !this.ctx) return;
    this.ctx.emit({ type: "stage", turnId: t.id, stage: "realtime", status: t.interrupted ? "aborted" : "completed" });
    if (t.interrupted) return;
    if (t.text) this.ctx.emit({ type: "transcript", turnId: t.id, role: "assistant", text: t.text, final: true });
    this.ctx.emit({ type: "response.done", responseSeq: t.seq });
    this.ctx.emit({ type: "state", state: "listening" });
  }

  private async runTools(calls: Json[]): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || calls.length === 0) return;
    const functionResponses = [];
    for (const call of calls) {
      const id = String(call.id ?? "");
      const name = String(call.name ?? "");
      const result = await ctx.callTool({ callId: id, name, arguments: parseToolArguments(call.args) });
      functionResponses.push({
        id,
        name,
        response: result.ok ? { result: result.result ?? null } : { error: result.error ?? "tool failed" },
      });
    }
    this.send({ toolResponse: { functionResponses } });
  }
}
