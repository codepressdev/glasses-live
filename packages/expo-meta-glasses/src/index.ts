export {
  createMetaWearablesDeviceAdapter,
  DEFAULT_PLAYBACK_SAMPLE_RATE,
  MetaGlassesUnavailableError,
} from "./adapter";
export type { MetaWearablesDeviceAdapter, MetaWearablesDeviceAdapterOptions } from "./adapter";
export { base64ToBytes, bytesToBase64 } from "./base64";
export { CAPTURE_LATEST_FRAME_INFO_TOOL, META_GLASSES_DEVICE_TOOLS, READ_GLASSES_STATUS_TOOL } from "./deviceTools";
export { loadNativeMetaGlassesModule, loadNativeMetaGlassesPreviewView, NATIVE_MODULE_NAME } from "./nativeModule";
export type {
  NativeAudioChunkEvent,
  NativeDeviceEvent,
  NativeEventMap,
  NativeMetaGlassesModule,
  NativePlaybackState,
  NativeSensorUpdateEvent,
  NativeSubscription,
  NativeVideoFrameEvent,
  MetaGlassesPreviewViewComponent,
  MetaGlassesPreviewViewProps,
} from "./nativeModule";
export * from "./types";

import { loadNativeMetaGlassesModule } from "./nativeModule";

/**
 * True when this build can talk to Meta glasses: the native module is linked
 * and was compiled with the Meta toolkit. False in stub builds, Expo Go, web,
 * Android and tests.
 */
export function isMetaGlassesAvailable(): boolean {
  const native = loadNativeMetaGlassesModule();
  if (!native) return false;
  try {
    return native.isAvailable() === true;
  } catch {
    return false;
  }
}
