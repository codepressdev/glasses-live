import { requireOptionalNativeModule } from "expo-modules-core";

import type {
  MetaGlassesAudioRoute,
  MetaGlassesBuildInfo,
  MetaGlassesFrameInfo,
  MetaGlassesMockAction,
  MetaGlassesPermissionStatus,
  MetaGlassesRegistrationState,
  MetaGlassesStartOptions,
  MetaGlassesStartResult,
  MetaGlassesStatus,
  PlaybackFlushResult,
} from "./types";

/** Name the Swift module registers with `Name(...)`. */
export const NATIVE_MODULE_NAME = "ExpoMetaGlasses";

export interface NativeAudioChunkEvent {
  /** Base64 PCM16 LE mono. */
  data: string;
  sampleRate: number;
  capturedAtMs: number;
  seq: number;
}

export interface NativeVideoFrameEvent {
  /** Base64 JPEG. */
  data: string;
  width: number;
  height: number;
  capturedAtMs: number;
  seq: number;
}

export interface NativeSensorUpdateEvent {
  key: string;
  capturedAtMs: number;
  ttlMs?: number;
  data: Record<string, unknown>;
}

export interface NativeDeviceEvent {
  type: string;
  [key: string]: unknown;
}

export interface NativePlaybackState {
  playedMs: number;
  queuedMs: number;
  playing: boolean;
}

export interface NativeEventMap {
  onAudioChunk: NativeAudioChunkEvent;
  onVideoFrame: NativeVideoFrameEvent;
  onSensorUpdate: NativeSensorUpdateEvent;
  onDeviceEvent: NativeDeviceEvent;
}

export interface NativeSubscription {
  remove(): void;
}

/** The surface the Swift module exposes. Every method exists in both stub and toolkit builds. */
export interface NativeMetaGlassesModule {
  isAvailable(): boolean;
  getBuildInfo(): MetaGlassesBuildInfo;

  configure(): Promise<void>;
  getRegistrationState(): Promise<MetaGlassesRegistrationState>;
  startRegistration(): Promise<void>;
  startUnregistration(): Promise<void>;
  handleUrl(url: string): Promise<boolean>;
  getCameraPermission(): Promise<MetaGlassesPermissionStatus>;
  requestCameraPermission(): Promise<MetaGlassesPermissionStatus>;

  start(options: MetaGlassesStartOptions): Promise<MetaGlassesStartResult>;
  stop(reason: string): Promise<void>;

  pushAudio(base64Pcm16: string, sampleRate: number): void;
  flushPlayback(): PlaybackFlushResult;
  getPlaybackState(): NativePlaybackState;
  getAudioRoute(): MetaGlassesAudioRoute | null;

  readGlassesStatus(): Promise<MetaGlassesStatus>;
  captureLatestFrameInfo(includeImage: boolean): Promise<MetaGlassesFrameInfo | null>;

  speak(text: string, language: string | null, rate: number | null): Promise<void>;
  stopSpeaking(): void;

  debugEnableMockDevice(videoUri: string | null): Promise<{ deviceId: string }>;
  debugMockDeviceAction(action: MetaGlassesMockAction, value: number | null): Promise<void>;
  debugDisableMockDevice(): Promise<void>;
  debugInjectWavAudio(uri: string, realtime: boolean): Promise<{ durationMs: number; chunks: number }>;

  addListener<K extends keyof NativeEventMap>(eventName: K, listener: (event: NativeEventMap[K]) => void): NativeSubscription;
}

/**
 * Loads the native module, or returns `null` when it is not linked (Expo Go,
 * web, Android, tests, or an app that did not install the pod). Never throws.
 */
export function loadNativeMetaGlassesModule(): NativeMetaGlassesModule | null {
  try {
    return requireOptionalNativeModule<NativeMetaGlassesModule>(NATIVE_MODULE_NAME) ?? null;
  } catch {
    return null;
  }
}
