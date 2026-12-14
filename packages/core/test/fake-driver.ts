import type { DriverContext, InterruptInfo, ModelDriver, TurnContext } from "../src/index.js";

/** Records everything the session hands to a driver. */
export class FakeDriver implements ModelDriver {
  readonly lane = "composed" as const;
  readonly provider = "fake";
  readonly model = "fake-1";
  readonly inputSampleRate: number;
  ctx: DriverContext | null = null;
  audioSamples = 0;
  audioCalls = 0;
  contexts: TurnContext[] = [];
  speechStarts = 0;
  speechEnds = 0;
  interrupts: InterruptInfo[] = [];
  stopped = false;

  constructor(inputSampleRate = 16_000) {
    this.inputSampleRate = inputSampleRate;
  }

  async start(ctx: DriverContext): Promise<void> {
    this.ctx = ctx;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  sendAudio(pcm: Int16Array): void {
    this.audioCalls++;
    this.audioSamples += pcm.length;
  }
  speechStarted(): void {
    this.speechStarts++;
  }
  speechEnded(): void {
    this.speechEnds++;
  }
  addContext(context: TurnContext): void {
    this.contexts.push(context);
  }
  interrupt(info: InterruptInfo): void {
    this.interrupts.push(info);
  }

  get notes(): string[] {
    return this.contexts.flatMap((c) => c.notes);
  }
  get images() {
    return this.contexts.flatMap((c) => c.images);
  }
}
