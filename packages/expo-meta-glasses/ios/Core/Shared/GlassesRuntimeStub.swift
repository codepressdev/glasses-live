import Foundation

#if !GLASSES_DAT_ENABLED
/// The zero-toolkit build. Links nothing beyond Foundation, touches no
/// microphone, camera, Bluetooth or audio session, and reports unavailable.
/// It has the same surface as the toolkit runtime so the Expo bridge compiles
/// unchanged in both modes.
final class GlassesRuntime {
  init(send: @escaping (String, [String: Any]) -> Void) {}

  var isAvailable: Bool { false }

  func configure() throws { throw GlassesError.notCompiled }
  func registrationState() throws -> String { "unavailable" }
  func startRegistration() async throws { throw GlassesError.notCompiled }
  func startUnregistration() async throws { throw GlassesError.notCompiled }
  func handleUrl(_ url: String) async throws -> Bool { false }
  func cameraPermission(request: Bool) async throws -> String { throw GlassesError.notCompiled }

  func start(_ options: [String: Any]) async throws -> [String: Any] { throw GlassesError.notCompiled }
  func stop(reason: String) {
    GlassesPreviewSink.shared.clear()
  }

  func pushAudio(base64: String, sampleRate: Double) throws {}
  func flushPlayback() -> [String: Any] { ["playedMs": 0, "droppedMs": 0, "flushLatencyMs": 0] }
  func playbackState() -> [String: Any] { ["playedMs": 0, "queuedMs": 0, "playing": false] }
  func audioRoute() -> [String: Any]? { nil }

  func readStatus() -> [String: Any] {
    return [
      "available": false,
      "sessionState": "idle",
      "linkState": "unknown",
      "batteryLevel": NSNull(),
      "charging": "unknown",
      "hinges": "unknown",
      "worn": "unknown",
      "glassesThermal": "unknown",
      "phoneThermal": "unknown",
      "audioRoute": NSNull(),
      "streamState": "stopped",
      "lastFrameAgeMs": NSNull(),
    ]
  }

  func latestFrameInfo(includeImage: Bool) -> [String: Any]? { nil }

  func speak(text: String, language: String?, rate: Double?) async throws { throw GlassesError.notCompiled }
  func stopSpeaking() {}

  func enableMockDevice(videoUri: String?) throws -> [String: Any] { throw GlassesError.notCompiled }
  func mockDeviceAction(_ action: String, value: Double?) throws { throw GlassesError.notCompiled }
  func disableMockDevice() async throws { throw GlassesError.notCompiled }
  func injectWav(uri: String, realtime: Bool) async throws -> [String: Any] { throw GlassesError.notCompiled }

  static func handleOpenURL(_ url: URL) -> Bool { false }
  static func runSelfTestIfRequested() {}
}
#endif
