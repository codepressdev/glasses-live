import {
  Emitter,
  type AudioChunk,
  type AudioFrame,
  type DeviceCapabilities,
  type DeviceToolContext,
  type DeviceToolSpec,
  type LiveDeviceAdapter,
  type LiveDeviceEvent,
  type SensorUpdate,
  type Unsubscribe,
} from "@glasses-live/core";

/**
 * Whatever your device's SDK, native module or driver gives you.
 * Replace this with the real thing; the adapter below only translates.
 */
export interface PinSdk {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  startMic(onPcm: (pcm: Int16Array, sampleRate: number) => void): void;
  stopMic(): void;
  play(pcm: Int16Array, sampleRate: number): void;
  stopPlayback(): void;
  readBatteryPercent(): Promise<number>;
  onBatteryChange(listener: (percent: number) => void): () => void;
  onLinkLost(listener: (reason: string) => void): () => void;
}

const READ_BATTERY: DeviceToolSpec = {
  name: "read_battery",
  description: "Read the pin's battery level in percent.",
  parameters: { type: "object", properties: {} },
};

/** An audio-only wearable pin: mic, speaker, a battery sensor and one device tool. */
export class ExamplePinAdapter implements LiveDeviceAdapter {
  readonly id = "example-pin";
  readonly kind = "audio" as const;
  readonly label = "Example audio pin";
  readonly capabilities: DeviceCapabilities = {
    audioIn: true,
    audioOut: true,
    videoIn: false,
    sensorIn: true,
    deviceTools: [READ_BATTERY],
  };

  private readonly audio = new Emitter<AudioFrame>();
  private readonly sensors = new Emitter<SensorUpdate>();
  private readonly events = new Emitter<LiveDeviceEvent>();
  private stopLinkWatch: (() => void) | null = null;
  private stopBatteryWatch: (() => void) | null = null;

  constructor(private readonly sdk: PinSdk) {}

  async connect(): Promise<void> {
    await this.sdk.connect();
    this.stopLinkWatch = this.sdk.onLinkLost((reason) => this.events.emit({ type: "disconnected", reason }));
    this.events.emit({ type: "connected" });
  }

  async disconnect(): Promise<void> {
    await this.stopSession();
    this.stopLinkWatch?.();
    await this.sdk.disconnect();
    this.events.emit({ type: "disconnected" });
  }

  /** Capture starts here and nowhere else. */
  async startSession(): Promise<void> {
    this.sdk.startMic((pcm, sampleRate) => this.audio.emit({ pcm, sampleRate, capturedAtMs: Date.now() }));
    this.stopBatteryWatch = this.sdk.onBatteryChange((percent) =>
      this.sensors.emit({ key: "battery", capturedAtMs: Date.now(), ttlMs: 60_000, data: { percent } }),
    );
  }

  async stopSession(): Promise<void> {
    this.stopBatteryWatch?.();
    this.stopBatteryWatch = null;
    this.sdk.stopMic();
    this.sdk.stopPlayback();
  }

  pushAudio(chunk: AudioChunk): void {
    this.sdk.play(chunk.pcm, chunk.sampleRate);
  }

  flushAudio(): void {
    this.sdk.stopPlayback();
  }

  onAudioFrame(listener: (frame: AudioFrame) => void): Unsubscribe {
    return this.audio.on(listener);
  }

  onSensorUpdate(listener: (update: SensorUpdate) => void): Unsubscribe {
    return this.sensors.on(listener);
  }

  onEvent(listener: (event: LiveDeviceEvent) => void): Unsubscribe {
    return this.events.on(listener);
  }

  listDeviceTools(): DeviceToolSpec[] {
    return [READ_BATTERY];
  }

  async invokeDeviceTool(name: string, _args: Record<string, unknown>, _context: DeviceToolContext): Promise<unknown> {
    if (name === "read_battery") return { percent: await this.sdk.readBatteryPercent() };
    throw new Error(`unknown device tool ${name}`);
  }
}
