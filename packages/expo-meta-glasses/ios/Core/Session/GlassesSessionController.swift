import CoreMedia
import Foundation

/// What the controller hands to the bridge.
enum GlassesEmission {
  case audioChunk(Data, sampleRate: Int, capturedAtMs: Double, seq: Int)
  case videoFrame(JPEGFrame)
  case sensor(key: String, capturedAtMs: Double, data: [String: Any])
  case event([String: Any])
}

struct GlassesStartOptions: Equatable {
  var video = true
  var resolution = "medium"
  /// Camera stream rate. Every frame feeds the native preview; model JPEGs stay at `jpegMaxFps`.
  var streamFrameRate: UInt = 24
  var jpegMaxFps: Double = 2
  var jpegMaxDimension = 768
  var jpegQuality: Double = 0.6
  var micChunkMs = 40
  /// Minimum time between activating the HFP audio session and starting the camera.
  var hfpSettleMs: Double = 2000
  var requireGlassesAudioRoute = false

  static let allowedFrameRates: [UInt] = [2, 7, 15, 24, 30]

  init() {}

  init(dictionary: [String: Any]) {
    if let v = dictionary["video"] as? Bool { video = v }
    if let v = dictionary["resolution"] as? String, ["low", "medium", "high"].contains(v) { resolution = v }
    if let v = (dictionary["streamFrameRate"] as? NSNumber)?.uintValue, Self.allowedFrameRates.contains(v) { streamFrameRate = v }
    if let v = (dictionary["jpegMaxFps"] as? NSNumber)?.doubleValue { jpegMaxFps = v }
    if let v = (dictionary["jpegMaxDimension"] as? NSNumber)?.intValue { jpegMaxDimension = v }
    if let v = (dictionary["jpegQuality"] as? NSNumber)?.doubleValue { jpegQuality = v }
    if let v = (dictionary["micChunkMs"] as? NSNumber)?.intValue { micChunkMs = min(max(v, 10), 200) }
    if let v = (dictionary["hfpSettleMs"] as? NSNumber)?.doubleValue { hfpSettleMs = min(max(v, 0), 10_000) }
    if let v = dictionary["requireGlassesAudioRoute"] as? Bool { requireGlassesAudioRoute = v }
  }
}

struct GlassesStartResult {
  var audioRoute: AudioRouteSnapshot
  var hfpLeadMs: Double
  var videoStarted: Bool

  func payload() -> [String: Any] {
    return ["audioRoute": audioRoute.payload(), "hfpLeadMs": hfpLeadMs.rounded(), "videoStarted": videoStarted]
  }
}

/// Runs one glasses session.
///
/// Start order (each step completes before the next):
///   0. iOS microphone permission checked (and requested once if undetermined);
///   1. audio session `.playAndRecord` / `.voiceChat` / Bluetooth HFP, activated,
///      glasses mic preferred, voice audio engine started (opens the HFP link);
///   2. route polled for at least `hfpSettleMs`, then checked: if the mic or
///      speaker is not on the glasses, `audio_not_on_glasses` is emitted (and
///      start fails when `requireGlassesAudioRoute`);
///   3. only then the toolkit camera stream.
///
/// Nothing touches audio, Bluetooth or the camera before `start()`. Closing the
/// hinges stops everything immediately; so does `stop()`.
final class GlassesSessionController {
  typealias Emit = (GlassesEmission) -> Void

  private let audioSession: AudioSessionControlling
  private let audio: VoiceAudioControlling
  private let camera: GlassesCameraSource?
  private let clock: GlassesClock
  private let preview: GlassesPreviewPublishing
  private let emit: Emit

  private let lock = NSLock()
  private let frameQueue = DispatchQueue(label: "glasses-live.frames", qos: .userInitiated)
  private var stateValue: GlassesSessionState = .idle
  private var generation = 0
  private var sampler: HEVCFrameSampler?
  private var latestFrame: JPEGFrame?
  private var deviceStatus = GlassesDeviceStatus()
  private var route: AudioRouteSnapshot?
  private var streamState = "stopped"
  private var lastSensorPayloads: [String: NSDictionary] = [:]
  private var routeToken: AnyObject?
  private var thermalToken: NSObjectProtocol?
  private var audioSeq = 0

  init(
    audioSession: AudioSessionControlling,
    audio: VoiceAudioControlling,
    camera: GlassesCameraSource?,
    clock: GlassesClock = SystemGlassesClock(),
    preview: GlassesPreviewPublishing = GlassesPreviewSink.shared,
    emit: @escaping Emit
  ) {
    self.audioSession = audioSession
    self.audio = audio
    self.camera = camera
    self.clock = clock
    self.preview = preview
    self.emit = emit
  }

  var state: GlassesSessionState {
    lock.lock()
    defer { lock.unlock() }
    return stateValue
  }

  // MARK: - Start / stop

  @discardableResult
  func start(options: GlassesStartOptions) async throws -> GlassesStartResult {
    let gen: Int = try lock.locked {
      guard stateValue == .idle else { throw GlassesError.alreadyRunning }
      stateValue = .starting
      generation += 1
      audioSeq = 0
      lastSensorPayloads = [:]
      return generation
    }
    emitState(.starting, reason: nil)

    do {
      // 0. Recording permission first: without it the voice engine's input
      //    node reports no format and the session cannot hear the user.
      try await audioSession.ensureMicrophonePermission()
      try checkStillStarting(gen)

      // 1. Bluetooth HFP voice session, before anything touches the camera.
      try audioSession.configureForGlassesVoice()
      try audioSession.activate()
      let activatedAt = clock.now()
      audioSession.preferGlassesInput()
      try audio.start(micChunkMs: options.micChunkMs) { [weak self] chunk in
        self?.handleMicChunk(chunk, generation: gen)
      }

      // 2. Give the HFP link time to come up, then check where audio goes.
      var current = audioSession.currentRoute()
      let settle = options.hfpSettleMs / 1000
      while clock.now() - activatedAt < settle {
        try checkStillStarting(gen)
        await clock.sleep(seconds: min(0.1, max(0, settle - (clock.now() - activatedAt))))
        if !current.inputOnGlasses { audioSession.preferGlassesInput() }
        current = audioSession.currentRoute()
      }
      try checkStillStarting(gen)
      applyRoute(current, initial: true)
      if !current.onGlasses && options.requireGlassesAudioRoute {
        throw GlassesError.audioNotOnGlasses(current.summary)
      }
      routeToken = audioSession.observeRouteChanges { [weak self] in self?.routeChanged(generation: gen) }
      observePhoneThermal(generation: gen)
      let hfpLeadMs = (clock.now() - activatedAt) * 1000

      // 3. Camera, strictly after the HFP session and route check.
      var videoStarted = false
      if options.video, let camera = camera {
        let samplerConfig = HEVCFrameSampler.Config(
          maxFps: options.jpegMaxFps,
          maxDimension: options.jpegMaxDimension,
          quality: options.jpegQuality
        )
        let made = HEVCFrameSampler(config: samplerConfig)
        let preview = self.preview
        made.wantsDecodedFrames = { preview.hasRenderers }
        made.onDecodedFrame = { [weak self] image in
          // Every decoded frame, at the stream rate, straight to the native preview.
          guard let self = self, self.isCurrent(gen) else { return }
          preview.publish(image)
        }
        lock.locked { sampler = made }
        try await camera.start(
          config: CameraStartConfig(resolution: options.resolution, frameRate: options.streamFrameRate),
          handlers: makeCameraHandlers(generation: gen)
        )
        videoStarted = true
      }

      try lock.locked {
        guard generation == gen, stateValue == .starting else { throw GlassesError.cancelled }
        stateValue = .running
      }
      emitState(.running, reason: nil)
      return GlassesStartResult(audioRoute: current, hfpLeadMs: hfpLeadMs, videoStarted: videoStarted)
    } catch {
      // stop() may already have torn down if it caused the cancellation.
      let ownsTeardown: Bool = lock.locked {
        guard generation == gen, stateValue == .starting else { return false }
        stateValue = .stopping
        generation += 1
        return true
      }
      if ownsTeardown {
        teardown()
        lock.locked { stateValue = .idle }
        emitState(.idle, reason: "start_failed")
      } else if lock.locked({ stateValue == .idle || stateValue == .stopping }) {
        // Stopped while the camera was still starting: make sure it is off.
        camera?.stop()
      }
      throw error
    }
  }

  /// Stops capture and playback now. Safe to call from any thread, at any time.
  func stop(reason: String) {
    guard beginStop() else { return }
    finishStop(reason: reason)
  }

  /// Marks the session stopping so every later frame, chunk and callback is dropped.
  private func beginStop() -> Bool {
    return lock.locked {
      guard stateValue == .starting || stateValue == .running else { return false }
      stateValue = .stopping
      generation += 1
      return true
    }
  }

  private func finishStop(reason: String) {
    emitState(.stopping, reason: reason)
    teardown()
    lock.locked { stateValue = .idle }
    emitState(.idle, reason: reason)
  }

  private func teardown() {
    camera?.stop()
    audio.stop()
    let (routeToken, thermalToken, sampler): (AnyObject?, NSObjectProtocol?, HEVCFrameSampler?) = lock.locked {
      let tokens = (self.routeToken, self.thermalToken, self.sampler)
      self.routeToken = nil
      self.thermalToken = nil
      self.sampler = nil
      // Frames are not kept once the session ends.
      self.latestFrame = nil
      self.streamState = "stopped"
      return tokens
    }
    audioSession.stopObservingRoute(routeToken)
    if let thermalToken = thermalToken { NotificationCenter.default.removeObserver(thermalToken) }
    // Blank the preview now, and again after any frame already being decoded.
    let preview = self.preview
    preview.clear()
    frameQueue.async {
      sampler?.invalidate()
      preview.clear()
    }
    audioSession.deactivate()
  }

  private func checkStillStarting(_ gen: Int) throws {
    try lock.locked {
      guard generation == gen, stateValue == .starting else { throw GlassesError.cancelled }
    }
  }

  private func isCurrent(_ gen: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == gen && (stateValue == .starting || stateValue == .running)
  }

  // MARK: - Audio

  private func handleMicChunk(_ chunk: Data, generation gen: Int) {
    let seq: Int? = lock.locked {
      guard generation == gen, stateValue == .starting || stateValue == .running else { return nil }
      audioSeq += 1
      return audioSeq
    }
    guard let seq = seq else { return }
    emit(.audioChunk(chunk, sampleRate: Int(PCM.micSampleRate), capturedAtMs: glassesNowMs(), seq: seq))
  }

  func enqueuePlayback(pcm16: Data, sampleRate: Double) throws {
    guard state == .running else { throw GlassesError.notRunning }
    try audio.enqueuePlayback(pcm16: pcm16, sampleRate: sampleRate)
  }

  func flushPlayback() -> PlaybackFlushResult {
    return audio.flushPlayback()
  }

  func playbackState() -> PlaybackState {
    return audio.playbackState()
  }

  /// Debug: pushes 16 kHz mono PCM16 through the microphone path, optionally in real time.
  func injectMicPCM16(_ data: Data, realtime: Bool, chunkMs: Int = 40) async throws -> Int {
    guard state == .starting || state == .running else { throw GlassesError.notRunning }
    let chunker = PCMChunker(sampleRate: PCM.micSampleRate, chunkMs: chunkMs)
    var chunks = chunker.append(data)
    if let rest = chunker.drain() { chunks.append(rest) }
    for chunk in chunks {
      guard state == .starting || state == .running else { break }
      audio.injectMicPCM16(chunk)
      if realtime { await clock.sleep(seconds: Double(chunkMs) / 1000) }
    }
    return chunks.count
  }

  // MARK: - Camera

  private func makeCameraHandlers(generation gen: Int) -> GlassesCameraHandlers {
    return GlassesCameraHandlers(
      onFrame: { [weak self] sample in self?.handleFrame(sample, generation: gen) },
      onStreamState: { [weak self] state in self?.handleStreamState(state, generation: gen) },
      onDeviceStatus: { [weak self] status in self?.handleDeviceStatus(status, generation: gen) },
      onHingesClosed: { [weak self] in self?.handleHingesClosed(generation: gen) },
      onError: { [weak self] code, message in
        guard let self = self, self.isCurrent(gen) else { return }
        self.emit(.event(["type": "error", "code": code, "message": message]))
      }
    )
  }

  private func handleFrame(_ sample: CMSampleBuffer, generation gen: Int) {
    let capturedAtMs = glassesNowMs()
    frameQueue.async { [weak self] in
      guard let self = self, self.isCurrent(gen) else { return }
      let sampler: HEVCFrameSampler? = self.lock.locked { self.sampler }
      guard let jpeg = sampler?.process(sample, capturedAtMs: capturedAtMs) else { return }
      let keep: Bool = self.lock.locked {
        guard self.generation == gen else { return false }
        self.latestFrame = jpeg
        return true
      }
      if keep { self.emit(.videoFrame(jpeg)) }
    }
  }

  private func handleStreamState(_ state: String, generation gen: Int) {
    guard isCurrent(gen) else { return }
    lock.locked { streamState = state }
    emit(.event(["type": "stream_state", "state": state]))
  }

  private func handleDeviceStatus(_ status: GlassesDeviceStatus, generation gen: Int) {
    guard isCurrent(gen) else { return }
    lock.locked { deviceStatus = status }
    let now = glassesNowMs()
    sendSensor("glasses.link", ["state": status.linkState], at: now)
    sendSensor("glasses.battery", [
      "level": status.batteryLevel.map { $0 as Any } ?? NSNull(),
      "charging": status.charging,
    ], at: now)
    sendSensor("glasses.hinges", ["state": status.hinges], at: now)
    sendSensor("glasses.worn", ["state": status.worn], at: now)
    sendSensor("glasses.thermal", ["level": status.thermal], at: now)
    if status.hinges == "closed" {
      handleHingesClosed(generation: gen)
    }
  }

  private func handleHingesClosed(generation gen: Int) {
    // Folded glasses: stop capture right away. Mark the session stopping
    // synchronously, then tear down off the toolkit's callback thread so its
    // own listeners are never re-entered.
    let stopping: Bool = lock.locked {
      guard generation == gen, stateValue == .starting || stateValue == .running else { return false }
      stateValue = .stopping
      generation += 1
      return true
    }
    guard stopping else { return }
    emit(.event(["type": "hinges_closed"]))
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      self?.finishStop(reason: "hinges_closed")
    }
  }

  // MARK: - Route & thermal telemetry

  private func applyRoute(_ snapshot: AudioRouteSnapshot, initial: Bool) {
    let previous: AudioRouteSnapshot? = lock.locked {
      let old = route
      route = snapshot
      return old
    }
    sendSensor("audio.route", snapshot.payload(), at: glassesNowMs())
    let wasOnGlasses = previous?.onGlasses ?? true
    if !snapshot.onGlasses && (initial || wasOnGlasses) {
      emit(.event([
        "type": "audio_not_on_glasses",
        "route": snapshot.payload(),
        "usesPhoneHardware": snapshot.usesPhoneHardware,
        "message": "Audio is \(snapshot.summary) instead of the glasses.",
      ]))
    } else if snapshot.onGlasses && previous != nil && !wasOnGlasses {
      emit(.event(["type": "audio_on_glasses", "route": snapshot.payload()]))
    }
  }

  private func routeChanged(generation gen: Int) {
    guard isCurrent(gen) else { return }
    applyRoute(audioSession.currentRoute(), initial: false)
  }

  private func observePhoneThermal(generation gen: Int) {
    sendSensor("phone.thermal", ["state": Self.phoneThermalState()], at: glassesNowMs())
    let token = NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      guard let self = self, self.isCurrent(gen) else { return }
      self.sendSensor("phone.thermal", ["state": Self.phoneThermalState()], at: glassesNowMs())
    }
    lock.locked { thermalToken = token }
  }

  static func phoneThermalState() -> String {
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "unknown"
    }
  }

  /// Emits a `sensor.update` only when the value for `key` changed.
  private func sendSensor(_ key: String, _ data: [String: Any], at capturedAtMs: Double) {
    let dict = data as NSDictionary
    let changed: Bool = lock.locked {
      if let last = lastSensorPayloads[key], last.isEqual(dict) { return false }
      lastSensorPayloads[key] = dict
      return true
    }
    if changed { emit(.sensor(key: key, capturedAtMs: capturedAtMs, data: data)) }
  }

  // MARK: - Status & tools

  func currentAudioRoute() -> AudioRouteSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return route
  }

  /// The `read_glasses_status` tool result.
  func statusPayload(available: Bool) -> [String: Any] {
    lock.lock()
    let status = deviceStatus
    let route = self.route
    let stream = streamState
    let frame = latestFrame
    let sessionState = stateValue
    lock.unlock()
    let now = glassesNowMs()
    return [
      "available": available,
      "sessionState": sessionState.rawValue,
      "linkState": status.linkState,
      "batteryLevel": status.batteryLevel.map { $0 as Any } ?? NSNull(),
      "charging": status.charging,
      "hinges": status.hinges,
      "worn": status.worn,
      "glassesThermal": status.thermal,
      "phoneThermal": Self.phoneThermalState(),
      "audioRoute": route.map { $0.payload() as Any } ?? NSNull(),
      "streamState": stream,
      "lastFrameAgeMs": frame.map { max(0, now - $0.capturedAtMs) as Any } ?? NSNull(),
    ]
  }

  /// The `capture_latest_frame_info` tool result, or nil before the first frame.
  func latestFrameInfo(includeImage: Bool) -> [String: Any]? {
    let frame: JPEGFrame? = lock.locked { latestFrame }
    guard let frame = frame else { return nil }
    var info: [String: Any] = [
      "width": frame.width,
      "height": frame.height,
      "bytes": frame.data.count,
      "capturedAtMs": frame.capturedAtMs,
      "ageMs": max(0, glassesNowMs() - frame.capturedAtMs),
      "seq": frame.seq,
    ]
    if includeImage { info["jpegBase64"] = frame.data.base64EncodedString() }
    return info
  }

  // MARK: - Events

  private func emitState(_ state: GlassesSessionState, reason: String?) {
    var event: [String: Any] = ["type": "state", "state": state.rawValue]
    if let reason = reason { event["reason"] = reason }
    emit(.event(event))
  }
}
