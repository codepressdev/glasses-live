import AVFoundation
import XCTest
@testable import MetaGlassesCore

final class SessionControllerTests: XCTestCase {
  private var log: CallLog!
  private var clock: FakeClock!
  private var audioSession: FakeAudioSession!
  private var audio: FakeVoiceAudio!
  private var camera: FakeCamera!
  private var recorder: EmissionRecorder!
  private var controller: GlassesSessionController!

  private func make(route: AudioRouteSnapshot = glassesRoute, withCamera: Bool = true) {
    log = CallLog()
    clock = FakeClock()
    audioSession = FakeAudioSession(log: log, route: route)
    audio = FakeVoiceAudio(log: log)
    camera = FakeCamera(log: log, clock: clock)
    recorder = EmissionRecorder()
    let recorder = self.recorder!
    controller = GlassesSessionController(
      audioSession: audioSession,
      audio: audio,
      camera: withCamera ? camera : nil,
      clock: clock,
      emit: { recorder.record($0) }
    )
  }

  // MARK: Nothing before start()

  func testNothingRunsBeforeStart() {
    make()
    XCTAssertEqual(log.all, [], "constructing the controller must not touch audio, Bluetooth or the camera")
    XCTAssertEqual(controller.state, .idle)
    XCTAssertFalse(audio.isRunning)
    XCTAssertFalse(camera.isStreaming)
    XCTAssertTrue(recorder.all.isEmpty)
    XCTAssertThrowsError(try controller.enqueuePlayback(pcm16: Data([0, 0]), sampleRate: 24_000))
    XCTAssertNil(controller.latestFrameInfo(includeImage: false))
  }

  func testRealAudioObjectsDoNothingUntilStarted() {
    let before = AVAudioSession.sharedInstance().category
    let engine = VoiceAudioEngine()
    _ = SystemAudioSession()
    XCTAssertFalse(engine.isRunning)
    XCTAssertFalse(engine.micActive)
    XCTAssertEqual(AVAudioSession.sharedInstance().category, before)
    XCTAssertEqual(engine.flushPlayback(), PlaybackFlushResult(playedMs: 0, droppedMs: 0, flushLatencyMs: 0))
  }

  // MARK: HFP-first ordering

  func testHFPSessionAndRouteCheckCompleteBeforeCameraStarts() async throws {
    make()
    var options = GlassesStartOptions()
    options.hfpSettleMs = 2000
    let activatedAtLeast = clock.now()
    let result = try await controller.start(options: options)

    let entries = log.all
    let activate = try XCTUnwrap(log.index(of: "session.activate"))
    let configure = try XCTUnwrap(log.index(of: "session.configure"))
    let audioStart = try XCTUnwrap(log.index(of: "audio.start"))
    let lastRoute = try XCTUnwrap(log.lastIndex(of: "session.route"))
    let cameraStart = try XCTUnwrap(log.index(of: "camera.start"), "camera never started: \(entries)")
    XCTAssertLessThan(configure, activate)
    XCTAssertLessThan(activate, audioStart)
    XCTAssertLessThan(audioStart, cameraStart)
    XCTAssertLessThan(lastRoute, cameraStart, "route check must finish before the camera starts: \(entries)")
    XCTAssertGreaterThanOrEqual(try XCTUnwrap(camera.startedAt) - activatedAtLeast, 2.0, "camera must wait for the HFP settle window")
    XCTAssertGreaterThanOrEqual(result.hfpLeadMs, 2000)
    XCTAssertTrue(result.videoStarted)
    XCTAssertTrue(result.audioRoute.onGlasses)
    XCTAssertEqual(controller.state, .running)
    XCTAssertEqual(recorder.states, ["starting", "running"])
    XCTAssertTrue(recorder.events(ofType: "audio_not_on_glasses").isEmpty)
    XCTAssertEqual(recorder.sensors.first(where: { $0.key == "audio.route" })?.data["onGlasses"] as? Bool, true)
  }

  func testRouteThatArrivesDuringSettleCountsAsGlasses() async throws {
    make(route: phoneRoute)
    audioSession.routeBecomesGlassesAfterReads = 3
    let result = try await controller.start(options: GlassesStartOptions())
    XCTAssertTrue(result.audioRoute.onGlasses)
    XCTAssertTrue(recorder.events(ofType: "audio_not_on_glasses").isEmpty)
    XCTAssertGreaterThan(log.all.filter { $0 == "session.preferGlassesInput" }.count, 1, "keeps asking for the HFP mic while waiting")
  }

  // MARK: Misroute negative

  func testBuiltInRouteEmitsAudioNotOnGlassesButStillStarts() async throws {
    make(route: phoneRoute)
    let result = try await controller.start(options: GlassesStartOptions())
    let misroutes = recorder.events(ofType: "audio_not_on_glasses")
    XCTAssertEqual(misroutes.count, 1)
    XCTAssertEqual(misroutes.first?["usesPhoneHardware"] as? Bool, true)
    let route = try XCTUnwrap(misroutes.first?["route"] as? [String: Any])
    XCTAssertEqual(route["onGlasses"] as? Bool, false)
    XCTAssertFalse(result.audioRoute.onGlasses)
    XCTAssertEqual(controller.state, .running)
    // The warning is emitted before the camera starts.
    XCTAssertNotNil(log.index(of: "camera.start"))
  }

  func testRequireGlassesRouteFailsStartWithoutStartingCamera() async {
    make(route: phoneRoute)
    var options = GlassesStartOptions()
    options.requireGlassesAudioRoute = true
    do {
      try await controller.start(options: options)
      XCTFail("start should fail when audio is on the phone")
    } catch let error as GlassesError {
      XCTAssertEqual(error.code, "audio_not_on_glasses")
    } catch {
      XCTFail("unexpected \(error)")
    }
    XCTAssertNil(log.index(of: "camera.start"), "camera must never start on a misroute")
    XCTAssertFalse(audio.isRunning)
    XCTAssertFalse(audioSession.isActive)
    XCTAssertEqual(controller.state, .idle)
    XCTAssertEqual(recorder.states.last, "idle")
    XCTAssertEqual(recorder.events(ofType: "audio_not_on_glasses").count, 1)
  }

  func testRealAudioSessionOnPhoneHardwareEmitsAudioNotOnGlasses() async throws {
    // The simulator has no Bluetooth: its route is the built-in mic/speaker,
    // exactly the misroute a user would hit with glasses disconnected.
    log = CallLog()
    clock = FakeClock()
    audio = FakeVoiceAudio(log: log)
    camera = FakeCamera(log: log, clock: clock)
    recorder = EmissionRecorder()
    let recorder = self.recorder!
    // A bare XCTest host has no microphone usage description to prompt with.
    let real = SystemAudioSession(microphonePermission: .notRequired)
    controller = GlassesSessionController(audioSession: real, audio: audio, camera: camera, clock: clock, emit: { recorder.record($0) })
    var options = GlassesStartOptions()
    options.hfpSettleMs = 200
    do {
      try await controller.start(options: options)
    } catch let error as GlassesError where error.code == "audio_session_failed" {
      throw XCTSkip("This simulator cannot activate an audio session: \(error.message)")
    }
    defer { controller.stop(reason: "test") }
    XCTAssertEqual(AVAudioSession.sharedInstance().category, .playAndRecord)
    XCTAssertEqual(AVAudioSession.sharedInstance().mode, .voiceChat)
    XCTAssertTrue(AVAudioSession.sharedInstance().categoryOptions.contains(SystemAudioSession.categoryOptions))
    let route = real.currentRoute()
    XCTAssertFalse(route.onGlasses)
    XCTAssertEqual(recorder.events(ofType: "audio_not_on_glasses").count, 1, "phone route: \(route.summary)")
  }

  func testLosingTheGlassesRouteMidSessionWarns() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    XCTAssertTrue(recorder.events(ofType: "audio_not_on_glasses").isEmpty)
    audioSession.route = phoneRoute
    audioSession.routeHandler?()
    XCTAssertEqual(recorder.events(ofType: "audio_not_on_glasses").count, 1)
    audioSession.route = glassesRoute
    audioSession.routeHandler?()
    XCTAssertEqual(recorder.events(ofType: "audio_on_glasses").count, 1)
  }

  // MARK: Teardown

  func testStopTearsDownWithinOneSecond() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let started = Date()
    controller.stop(reason: "requested")
    let elapsed = Date().timeIntervalSince(started)
    XCTAssertLessThan(elapsed, 1.0)
    XCTAssertFalse(camera.isStreaming)
    XCTAssertFalse(audio.isRunning)
    XCTAssertFalse(audioSession.isActive)
    XCTAssertEqual(controller.state, .idle)
    XCTAssertEqual(recorder.states, ["starting", "running", "stopping", "idle"])
    // Camera goes off before audio.
    XCTAssertLessThan(try XCTUnwrap(log.index(of: "camera.stop")), try XCTUnwrap(log.index(of: "audio.stop")))
  }

  func testHingesClosedStreamErrorStopsCaptureWithinOneSecond() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let handlers = try XCTUnwrap(camera.handlers)
    handlers.onHingesClosed()
    // Capture after the hinge event must be dropped at once.
    audio.emitMic(Data(repeating: 1, count: 1280))
    XCTAssertTrue(recorder.audioChunks.isEmpty)
    let elapsed = waitUntil(timeout: 1.0) { controller.state == .idle && !camera.isStreaming && !audio.isRunning }
    XCTAssertNotNil(elapsed, "teardown must finish within 1 s of hinges closing")
    XCTAssertEqual(recorder.events(ofType: "hinges_closed").count, 1)
    XCTAssertEqual(recorder.events(ofType: "state").last?["reason"] as? String, "hinges_closed")
  }

  func testHingesClosedDeviceStateStopsCaptureWithinOneSecond() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let handlers = try XCTUnwrap(camera.handlers)
    handlers.onDeviceStatus(GlassesDeviceStatus(linkState: "connected", batteryLevel: 55, charging: "notCharging", hinges: "closed", worn: "doffed", thermal: "none"))
    let elapsed = waitUntil(timeout: 1.0) { controller.state == .idle && !camera.isStreaming && !audio.isRunning }
    XCTAssertNotNil(elapsed)
    XCTAssertEqual(recorder.sensors.first(where: { $0.key == "glasses.hinges" })?.data["state"] as? String, "closed")
  }

  func testStopDuringStartCancelsAndLeavesCameraOff() async throws {
    make()
    var options = GlassesStartOptions()
    options.hfpSettleMs = 5000
    clock.realDelayNanoseconds = 20_000_000
    let controller = self.controller!
    async let started: GlassesStartResult = controller.start(options: options)
    _ = waitUntil(timeout: 1) { self.log.index(of: "audio.start") != nil }
    controller.stop(reason: "requested")
    do {
      _ = try await started
      XCTFail("start should be cancelled")
    } catch let error as GlassesError {
      XCTAssertEqual(error, .cancelled)
    }
    XCTAssertNil(log.index(of: "camera.start"))
    XCTAssertEqual(controller.state, .idle)
  }

  // MARK: Telemetry, audio and tools

  func testSensorTelemetryIsEmittedOncePerChange() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let handlers = try XCTUnwrap(camera.handlers)
    let status = GlassesDeviceStatus(linkState: "connected", batteryLevel: 80, charging: "charging", hinges: "open", worn: "donned", thermal: "light")
    handlers.onDeviceStatus(status)
    handlers.onDeviceStatus(status)
    var lower = status
    lower.batteryLevel = 79
    handlers.onDeviceStatus(lower)
    let battery = recorder.sensors.filter { $0.key == "glasses.battery" }
    XCTAssertEqual(battery.count, 2)
    XCTAssertEqual(battery.last?.data["level"] as? Int, 79)
    XCTAssertEqual(battery.last?.data["charging"] as? String, "charging")
    let keys = Set(recorder.sensors.map { $0.key })
    XCTAssertTrue(keys.isSuperset(of: ["audio.route", "phone.thermal", "glasses.link", "glasses.battery", "glasses.hinges", "glasses.worn", "glasses.thermal"]))
  }

  func testReadGlassesStatusTool() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    camera.handlers?.onDeviceStatus(GlassesDeviceStatus(linkState: "connected", batteryLevel: 64, charging: "notCharging", hinges: "open", worn: "donned", thermal: "none"))
    camera.handlers?.onStreamState("streaming")
    let status = controller.statusPayload(available: true)
    XCTAssertEqual(status["available"] as? Bool, true)
    XCTAssertEqual(status["sessionState"] as? String, "running")
    XCTAssertEqual(status["batteryLevel"] as? Int, 64)
    XCTAssertEqual(status["hinges"] as? String, "open")
    XCTAssertEqual(status["worn"] as? String, "donned")
    XCTAssertEqual(status["streamState"] as? String, "streaming")
    XCTAssertEqual((status["audioRoute"] as? [String: Any])?["onGlasses"] as? Bool, true)
    XCTAssertTrue(status["lastFrameAgeMs"] is NSNull)
    XCTAssertNotNil(status["phoneThermal"] as? String)
    XCTAssertTrue(JSONSerialization.isValidJSONObject(status))
  }

  func testMicChunksFlowOnlyWhileRunning() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    audio.emitMic(Data(repeating: 2, count: 1280))
    XCTAssertEqual(recorder.audioChunks.count, 1)
    controller.stop(reason: "requested")
    audio.emitMic(Data(repeating: 3, count: 1280))
    XCTAssertEqual(recorder.audioChunks.count, 1)
  }

  func testPlaybackAndFlushPassThrough() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    try controller.enqueuePlayback(pcm16: Data(repeating: 0, count: 480), sampleRate: 24_000)
    XCTAssertEqual(audio.enqueued.count, 1)
    XCTAssertEqual(controller.flushPlayback().playedMs, 120)
  }

  func testInjectedAudioUsesTheMicrophonePath() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let oneSecond = Data(repeating: 0, count: 32_000)
    let chunks = try await controller.injectMicPCM16(oneSecond, realtime: false, chunkMs: 40)
    XCTAssertEqual(chunks, 25)
    XCTAssertEqual(recorder.audioChunks.count, 25)
  }

  func testAudioOnlyStartSkipsCamera() async throws {
    make(withCamera: true)
    var options = GlassesStartOptions()
    options.video = false
    let result = try await controller.start(options: options)
    XCTAssertFalse(result.videoStarted)
    XCTAssertNil(log.index(of: "camera.start"))
  }

  func testCameraFailureRollsBackEverything() async {
    make()
    camera.startError = GlassesError.camera("no glasses")
    do {
      try await controller.start(options: GlassesStartOptions())
      XCTFail("expected failure")
    } catch {}
    XCTAssertFalse(audio.isRunning)
    XCTAssertFalse(audioSession.isActive)
    XCTAssertEqual(controller.state, .idle)
  }

  // MARK: Microphone permission

  func testMicrophonePermissionIsCheckedBeforeTheAudioSessionIsConfigured() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    let permission = try XCTUnwrap(log.index(of: "session.micPermission"))
    let configure = try XCTUnwrap(log.index(of: "session.configure"))
    let activate = try XCTUnwrap(log.index(of: "session.activate"))
    XCTAssertEqual(permission, 0, "nothing may run before the permission check: \(log.all)")
    XCTAssertLessThan(permission, configure)
    XCTAssertLessThan(permission, activate)
    XCTAssertEqual(controller.state, .running)
  }

  func testDeniedMicrophoneFailsStartCleanly() async {
    make()
    audioSession.microphonePermissionError = GlassesError.audioSession(MicrophonePermissionSource.deniedMessage)
    do {
      try await controller.start(options: GlassesStartOptions())
      XCTFail("start should fail without microphone permission")
    } catch let error as GlassesError {
      XCTAssertEqual(error.code, "audio_session_failed")
      XCTAssertEqual(error.message, "Microphone permission is off. Enable Microphone for CodePress in iOS Settings.")
    } catch {
      XCTFail("unexpected \(error)")
    }
    // Nothing was configured, activated, recorded or streamed.
    XCTAssertNil(log.index(of: "session.configure"))
    XCTAssertNil(log.index(of: "session.activate"))
    XCTAssertNil(log.index(of: "audio.start"))
    XCTAssertNil(log.index(of: "camera.start"))
    XCTAssertFalse(audio.isRunning)
    XCTAssertFalse(audioSession.isActive)
    // The usual start_failed teardown, so JS sees idle and the controller can start again.
    XCTAssertEqual(controller.state, .idle)
    XCTAssertEqual(recorder.states, ["starting", "idle"])
    XCTAssertEqual(recorder.events(ofType: "state").last?["reason"] as? String, "start_failed")
    audioSession.microphonePermissionError = nil
    let restarted = try? await controller.start(options: GlassesStartOptions())
    XCTAssertNotNil(restarted)
    XCTAssertEqual(controller.state, .running)
  }

  func testMicrophonePermissionSourceAsksOnlyWhenUndetermined() async throws {
    final class Asked: @unchecked Sendable { var count = 0 }
    let asked = Asked()

    let granted = MicrophonePermissionSource(current: { .granted }, request: { asked.count += 1; return false })
    try await granted.ensureGranted()
    XCTAssertEqual(asked.count, 0)

    let denied = MicrophonePermissionSource(current: { .denied }, request: { asked.count += 1; return true })
    do {
      try await denied.ensureGranted()
      XCTFail("denied permission must throw")
    } catch let error as GlassesError {
      XCTAssertEqual(error, .audioSession(MicrophonePermissionSource.deniedMessage))
    }
    XCTAssertEqual(asked.count, 0, "a denied permission is not asked again")

    let allows = MicrophonePermissionSource(current: { .undetermined }, request: { asked.count += 1; return true })
    try await allows.ensureGranted()
    XCTAssertEqual(asked.count, 1)

    let refuses = MicrophonePermissionSource(current: { .undetermined }, request: { asked.count += 1; return false })
    do {
      try await refuses.ensureGranted()
      XCTFail("refusing the prompt must throw")
    } catch let error as GlassesError {
      XCTAssertEqual(error, .audioSession(MicrophonePermissionSource.deniedMessage))
    }
    XCTAssertEqual(asked.count, 2)
  }

  // MARK: Voice audio engine locking

  func testVoiceAudioEngineDoesNotHoldItsLockWhileStartingTheEngine() throws {
    let engine = VoiceAudioEngine()
    var lockFreeAtEngineStart: Bool?
    engine.willStartEngine = { [unowned engine] in lockFreeAtEngineStart = engine.isLockFreeForTesting }
    defer { engine.stop() }
    do {
      try engine.start(micChunkMs: 40) { _ in }
    } catch let error as GlassesError where error.code == "audio_engine_failed" {
      // The hook still ran; only the hardware start is unavailable here.
      XCTAssertEqual(lockFreeAtEngineStart, true)
      throw XCTSkip("This simulator cannot start an audio engine: \(error.message)")
    }
    XCTAssertEqual(lockFreeAtEngineStart, true, "AVAudioEngine prepare/start must run without the state lock held")
    XCTAssertTrue(engine.isRunning)
    XCTAssertTrue(engine.isLockFreeForTesting)
    engine.stop()
    XCTAssertFalse(engine.isRunning)
    XCTAssertFalse(engine.micActive)
  }

  func testVoiceAudioEngineStopDuringStartWins() throws {
    let engine = VoiceAudioEngine()
    // stop() takes the state lock: it would deadlock here if start() held it.
    engine.willStartEngine = { [unowned engine] in engine.stop() }
    do {
      try engine.start(micChunkMs: 40) { _ in }
    } catch let error as GlassesError where error.code == "audio_engine_failed" {
      throw XCTSkip("This simulator cannot start an audio engine: \(error.message)")
    }
    XCTAssertFalse(engine.isRunning, "a start that stop() overtook must not leave the engine running")
    XCTAssertFalse(engine.micActive)
    engine.willStartEngine = nil
    try engine.start(micChunkMs: 40) { _ in }
    XCTAssertTrue(engine.isRunning, "the engine can start again afterwards")
    engine.stop()
  }

  func testSecondStartIsRejected() async throws {
    make()
    try await controller.start(options: GlassesStartOptions())
    do {
      try await controller.start(options: GlassesStartOptions())
      XCTFail("expected already_running")
    } catch let error as GlassesError {
      XCTAssertEqual(error, .alreadyRunning)
    }
  }

  func testStartOptionsParsingClampsValues() {
    let options = GlassesStartOptions(dictionary: [
      "video": false,
      "resolution": "ultra",
      "streamFrameRate": 9,
      "jpegMaxFps": 10,
      "jpegMaxDimension": 4000,
      "micChunkMs": 1,
      "hfpSettleMs": 50_000,
      "requireGlassesAudioRoute": true,
    ])
    XCTAssertFalse(options.video)
    XCTAssertEqual(options.resolution, "medium")
    XCTAssertEqual(options.streamFrameRate, 24, "an unsupported rate keeps the default")
    XCTAssertEqual(options.micChunkMs, 10)
    XCTAssertEqual(options.hfpSettleMs, 10_000)
    XCTAssertTrue(options.requireGlassesAudioRoute)
    let sampler = HEVCFrameSampler(config: .init(maxFps: options.jpegMaxFps, maxDimension: options.jpegMaxDimension, quality: 0.6))
    XCTAssertEqual(sampler.config.maxFps, 2)
    XCTAssertEqual(sampler.config.maxDimension, 768)
  }
}
