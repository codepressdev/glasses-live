import CoreMedia
import Foundation

/// Device-reported state of the glasses (from the toolkit's device state).
struct GlassesDeviceStatus: Equatable {
  var linkState: String = "unknown"
  var batteryLevel: Int?
  var charging: String = "unknown"
  var hinges: String = "unknown"
  var worn: String = "unknown"
  var thermal: String = "unknown"
}

struct CameraStartConfig: Equatable {
  /// "low" (360×640), "medium" (504×896) or "high" (720×1280).
  var resolution: String = "medium"
  /// 2, 7, 15, 24 or 30.
  var frameRate: UInt = 7
}

/// Callbacks a camera source reports through. All may be called from any thread.
struct GlassesCameraHandlers {
  var onFrame: (CMSampleBuffer) -> Void
  var onStreamState: (String) -> Void
  var onDeviceStatus: (GlassesDeviceStatus) -> Void
  var onHingesClosed: () -> Void
  var onError: (_ code: String, _ message: String) -> Void
}

/// The glasses camera + device telemetry. The toolkit implementation lives in
/// DAT/; tests use fakes.
protocol GlassesCameraSource: AnyObject {
  func start(config: CameraStartConfig, handlers: GlassesCameraHandlers) async throws
  func stop()
}

/// Seconds-based clock so tests can run the HFP settle wait instantly.
protocol GlassesClock {
  func now() -> TimeInterval
  func sleep(seconds: TimeInterval) async
}

struct SystemGlassesClock: GlassesClock {
  func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
  func sleep(seconds: TimeInterval) async {
    guard seconds > 0 else { return }
    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
  }
}
