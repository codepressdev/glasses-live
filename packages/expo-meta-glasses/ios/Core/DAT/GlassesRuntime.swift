#if GLASSES_DAT_ENABLED
import Foundation

/// The toolkit-enabled runtime behind the Expo bridge. Plain Swift so it
/// builds and tests without React Native. Creates nothing until used.
final class GlassesRuntime {
  private let send: (String, [String: Any]) -> Void
  private let lock = NSLock()
  private var controller: GlassesSessionController?
  private var speech: SpeechHelper?

  init(send: @escaping (String, [String: Any]) -> Void) {
    self.send = send
  }

  var isAvailable: Bool { true }

  func configure() throws { try DATToolkit.configureIfNeeded() }
  func registrationState() throws -> String { try DATToolkit.registrationState() }
  func startRegistration() async throws { try await DATToolkit.startRegistration() }
  func startUnregistration() async throws { try await DATToolkit.startUnregistration() }

  func handleUrl(_ url: String) async throws -> Bool {
    guard let parsed = URL(string: url) else { return false }
    return await DATToolkit.handleUrl(parsed)
  }

  func cameraPermission(request: Bool) async throws -> String {
    return try await DATToolkit.cameraPermission(request: request)
  }

  // MARK: Session

  private func sessionController() -> GlassesSessionController {
    return lock.locked {
      if let existing = controller { return existing }
      let made = GlassesSessionController(
        audioSession: SystemAudioSession(),
        audio: VoiceAudioEngine(),
        camera: DATGlassesCameraSource(),
        emit: { [weak self] emission in self?.dispatch(emission) }
      )
      controller = made
      return made
    }
  }

  func start(_ options: [String: Any]) async throws -> [String: Any] {
    try DATToolkit.configureIfNeeded()
    let result = try await sessionController().start(options: GlassesStartOptions(dictionary: options))
    return result.payload()
  }

  func stop(reason: String) {
    lock.locked { controller }?.stop(reason: reason)
    speech?.stop()
    GlassesPreviewSink.shared.clear()
  }

  func pushAudio(base64: String, sampleRate: Double) throws {
    guard let data = Data(base64Encoded: base64) else {
      throw GlassesError.invalidArgument("pushAudio expects base64 PCM16.")
    }
    guard let controller = lock.locked({ controller }) else { throw GlassesError.notRunning }
    try controller.enqueuePlayback(pcm16: data, sampleRate: sampleRate > 0 ? sampleRate : PCM.playbackSampleRate)
  }

  func flushPlayback() -> [String: Any] {
    let result = lock.locked { controller }?.flushPlayback() ?? PlaybackFlushResult(playedMs: 0, droppedMs: 0, flushLatencyMs: 0)
    return result.payload()
  }

  func playbackState() -> [String: Any] {
    let state = lock.locked { controller }?.playbackState() ?? PlaybackState(playedMs: 0, queuedMs: 0, playing: false)
    return state.payload()
  }

  func audioRoute() -> [String: Any]? {
    return lock.locked { controller }?.currentAudioRoute()?.payload()
  }

  func readStatus() -> [String: Any] {
    return sessionController().statusPayload(available: true)
  }

  func latestFrameInfo(includeImage: Bool) -> [String: Any]? {
    return lock.locked { controller }?.latestFrameInfo(includeImage: includeImage)
  }

  // MARK: On-device speech

  func speak(text: String, language: String?, rate: Double?) async throws {
    let helper: SpeechHelper = lock.locked {
      if let existing = speech { return existing }
      let made = SpeechHelper()
      speech = made
      return made
    }
    await helper.speak(text, language: language, rate: rate)
  }

  func stopSpeaking() {
    speech?.stop()
  }

  // MARK: Debug tooling

  func enableMockDevice(videoUri: String?) throws -> [String: Any] {
    #if DEBUG && canImport(MWDATMockDevice)
    let url = try videoUri.map { try Self.fileURL($0) }
    return ["deviceId": try MockDeviceHarness.shared.enable(videoURL: url)]
    #else
    throw GlassesError.unavailable("The Mock Device Kit is only linked in Debug builds.")
    #endif
  }

  func mockDeviceAction(_ action: String, value: Double?) throws {
    #if DEBUG && canImport(MWDATMockDevice)
    try MockDeviceHarness.shared.perform(action, value: value)
    #else
    throw GlassesError.unavailable("The Mock Device Kit is only linked in Debug builds.")
    #endif
  }

  func disableMockDevice() async throws {
    #if DEBUG && canImport(MWDATMockDevice)
    MockDeviceHarness.shared.disable()
    #else
    throw GlassesError.unavailable("The Mock Device Kit is only linked in Debug builds.")
    #endif
  }

  /// Debug: plays a WAV file into the microphone path of the running session.
  func injectWav(uri: String, realtime: Bool) async throws -> [String: Any] {
    #if DEBUG
    guard let controller = lock.locked({ controller }) else { throw GlassesError.notRunning }
    let data = try Data(contentsOf: try Self.fileURL(uri))
    let audio = try WavReader.parse(data)
    let pcm = try WavReader.micPCM16(from: audio)
    let chunks = try await controller.injectMicPCM16(pcm, realtime: realtime)
    return ["durationMs": audio.durationMs.rounded(), "chunks": chunks]
    #else
    throw GlassesError.unavailable("WAV injection is only available in Debug builds.")
    #endif
  }

  static func fileURL(_ uri: String) throws -> URL {
    if let url = URL(string: uri), url.isFileURL { return url }
    if uri.hasPrefix("/") { return URL(fileURLWithPath: uri) }
    throw GlassesError.invalidArgument("Expected a local file URI, got \(uri).")
  }

  /// Debug simulator self-test hook; does nothing unless launched with `-GlassesLiveSelfTest`.
  static func runSelfTestIfRequested() {
    #if DEBUG && canImport(MWDATMockDevice)
    GlassesSelfTest.runIfRequested()
    #endif
  }

  static func handleOpenURL(_ url: URL) -> Bool {
    // Only toolkit callbacks carry this query item; leave every other link alone.
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    guard items.contains(where: { $0.name == "metaWearablesAction" }) else { return false }
    Task { _ = await DATToolkit.handleUrl(url) }
    return true
  }

  // MARK: Events

  private func dispatch(_ emission: GlassesEmission) {
    switch emission {
    case let .audioChunk(data, sampleRate, capturedAtMs, seq):
      send("onAudioChunk", [
        "data": data.base64EncodedString(),
        "sampleRate": sampleRate,
        "capturedAtMs": capturedAtMs,
        "seq": seq,
      ])
    case let .videoFrame(frame):
      send("onVideoFrame", [
        "data": frame.data.base64EncodedString(),
        "width": frame.width,
        "height": frame.height,
        "capturedAtMs": frame.capturedAtMs,
        "seq": frame.seq,
      ])
    case let .sensor(key, capturedAtMs, data):
      send("onSensorUpdate", ["key": key, "capturedAtMs": capturedAtMs, "data": data])
    case let .event(event):
      send("onDeviceEvent", event)
    }
  }
}
#endif
