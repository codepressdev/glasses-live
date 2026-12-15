#if GLASSES_DAT_ENABLED && DEBUG && canImport(MWDATMockDevice)
import CoreGraphics
import Foundation

/// Debug-only end-to-end check on the iOS Simulator, run when the app is
/// launched with `-GlassesLiveSelfTest`. Pairs Mock Device Kit glasses, runs a
/// real toolkit session (camera stream → VideoToolbox → JPEG), injects a WAV
/// file through the microphone path, folds the glasses, prints one
/// `GLASSES_SELFTEST_RESULT {json}` line and exits. Never runs otherwise.
enum GlassesSelfTest {
  static let launchArgument = "-GlassesLiveSelfTest"

  static func runIfRequested() {
    guard ProcessInfo.processInfo.arguments.contains(launchArgument) else { return }
    let env = ProcessInfo.processInfo.environment
    Task.detached {
      let result = await run(videoPath: env["GLASSES_SELFTEST_VIDEO"], wavPath: env["GLASSES_SELFTEST_WAV"])
      let data = (try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])) ?? Data("{}".utf8)
      print("GLASSES_SELFTEST_RESULT " + (String(data: data, encoding: .utf8) ?? "{}"))
      fflush(stdout)
      exit(0)
    }
  }

  private final class Recorder {
    private let lock = NSLock()
    private(set) var frames: [JPEGFrame] = []
    private(set) var audioChunks = 0
    private(set) var sensorKeys = Set<String>()
    private(set) var eventTypes: [String] = []

    func record(_ emission: GlassesEmission) {
      lock.locked {
        switch emission {
        case let .videoFrame(frame): frames.append(frame)
        case .audioChunk: audioChunks += 1
        case let .sensor(key, _, _): sensorKeys.insert(key)
        case let .event(event): eventTypes.append(event["type"] as? String ?? "?")
        }
      }
    }

    func snapshot() -> (frames: [JPEGFrame], audio: Int, sensors: [String], events: [String]) {
      return lock.locked { (frames, audioChunks, sensorKeys.sorted(), eventTypes) }
    }
  }

  /// Counts what a mounted native preview view would draw.
  private final class PreviewCounter: GlassesPreviewRendering {
    private let lock = NSLock()
    private var frames = 0
    private var blank = true
    func renderPreview(_ image: CGImage?) {
      lock.locked {
        if image != nil { frames += 1 }
        blank = image == nil
      }
    }
    var snapshot: (frames: Int, blank: Bool) { lock.locked { (frames, blank) } }
  }

  /// Stands in for the voice engine when the CI simulator has no audio device.
  private final class InjectedOnlyAudio: VoiceAudioControlling {
    private var chunker: PCMChunker?
    private var onChunk: ((Data) -> Void)?
    private(set) var isRunning = false
    func start(micChunkMs: Int, onChunk: @escaping (Data) -> Void) throws {
      chunker = PCMChunker(sampleRate: PCM.micSampleRate, chunkMs: micChunkMs)
      self.onChunk = onChunk
      isRunning = true
    }
    func stop() { isRunning = false; onChunk = nil }
    func enqueuePlayback(pcm16: Data, sampleRate: Double) throws {}
    func flushPlayback() -> PlaybackFlushResult { PlaybackFlushResult(playedMs: 0, droppedMs: 0, flushLatencyMs: 0) }
    func playbackState() -> PlaybackState { PlaybackState(playedMs: 0, queuedMs: 0, playing: false) }
    func injectMicPCM16(_ data: Data) { for chunk in chunker?.append(data) ?? [] { onChunk?(chunk) } }
  }

  private static func waitFor(seconds: Double, _ condition: () -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
      if condition() { return true }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return condition()
  }

  static func run(videoPath: String?, wavPath: String?) async -> [String: Any] {
    var result: [String: Any] = ["ok": false]
    do {
      result["mockDeviceId"] = try MockDeviceHarness.shared.enable(videoURL: videoPath.map { URL(fileURLWithPath: $0) })
      try MockDeviceHarness.shared.perform("battery", value: 64)

      var options = GlassesStartOptions()
      options.hfpSettleMs = 500
      let preview = PreviewCounter()
      await MainActor.run { GlassesPreviewSink.shared.attach(preview) }
      defer { GlassesPreviewSink.shared.detach(preview) }
      var recorder = Recorder()
      var controller: GlassesSessionController
      var start: GlassesStartResult
      do {
        let rec = recorder
        // The self-test runs unattended (CI simulators): it must never wait on
        // the iOS microphone prompt. Without permission the engine fails and
        // the injected-audio fallback below takes over.
        controller = GlassesSessionController(
          audioSession: SystemAudioSession(microphonePermission: .notRequired), audio: VoiceAudioEngine(),
          camera: DATGlassesCameraSource(),
          emit: { rec.record($0) })
        start = try await controller.start(options: options)
        result["voiceEngine"] = "real"
      } catch let error as GlassesError where error.code == "audio_engine_failed" || error.code == "audio_session_failed" {
        result["voiceEngine"] = "injected-only (\(error.message))"
        recorder = Recorder()
        let rec = recorder
        controller = GlassesSessionController(
          audioSession: SystemAudioSession(microphonePermission: .notRequired), audio: InjectedOnlyAudio(),
          camera: DATGlassesCameraSource(),
          emit: { rec.record($0) })
        start = try await controller.start(options: options)
      }
      result["start"] = start.payload()

      let streamStarted = Date()
      _ = await waitFor(seconds: 20) { recorder.snapshot().frames.count >= 5 }
      let frames = recorder.snapshot().frames
      result["frameCount"] = frames.count
      result["frameWindowMs"] = (Date().timeIntervalSince(streamStarted) * 1000).rounded()
      result["frameMaxDimension"] = frames.map { max($0.width, $0.height) }.max() ?? 0
      result["frameSizes"] = Array(Set(frames.map { "\($0.width)x\($0.height)" })).sorted()
      result["framesAreJPEG"] = frames.allSatisfy { $0.data.starts(with: [0xFF, 0xD8, 0xFF]) }
      let gaps = zip(frames, frames.dropFirst()).map { $1.capturedAtMs - $0.capturedAtMs }
      result["minFrameGapMs"] = gaps.min() ?? -1
      result["previewFrames"] = preview.snapshot.frames

      if let wavPath = wavPath {
        let audio = try WavReader.parse(try Data(contentsOf: URL(fileURLWithPath: wavPath)))
        let before = recorder.snapshot().audio
        let injected = try await controller.injectMicPCM16(try WavReader.micPCM16(from: audio), realtime: false)
        // Chunks are emitted asynchronously; the real engine's own mic chunks may be interleaved.
        _ = await waitFor(seconds: 2) { recorder.snapshot().audio - before >= injected }
        result["wavChunks"] = injected
        result["wavDurationMs"] = audio.durationMs.rounded()
        result["audioChunksFromWav"] = recorder.snapshot().audio - before
      }

      result["status"] = controller.statusPayload(available: true)
      result["frameInfo"] = controller.latestFrameInfo(includeImage: false).map { $0 as Any } ?? NSNull()

      let folded = Date()
      try MockDeviceHarness.shared.perform("fold", value: nil)
      let stopped = await waitFor(seconds: 3) { controller.state == .idle }
      result["hingeStopMs"] = stopped ? (Date().timeIntervalSince(folded) * 1000).rounded() : -1
      result["stateAfterFold"] = controller.state.rawValue
      let snapshot = recorder.snapshot()
      result["sensorKeys"] = snapshot.sensors
      result["events"] = snapshot.events
      controller.stop(reason: "selftest_done")
      result["previewBlankAfterStop"] = await waitFor(seconds: 2) { preview.snapshot.blank }
      MockDeviceHarness.shared.disable()
      result["ok"] = true
    } catch {
      result["error"] = String(describing: error)
      result["configureError"] = DATToolkit.lastConfigureError ?? NSNull()
      MockDeviceHarness.shared.disable()
    }
    return result
  }
}
#endif
