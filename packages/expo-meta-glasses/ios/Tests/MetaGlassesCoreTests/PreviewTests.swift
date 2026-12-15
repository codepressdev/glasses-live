import AVFoundation
import CoreGraphics
import CoreMedia
import XCTest
@testable import MetaGlassesCore

/// Records what a preview view would draw.
final class RecordingRenderer: GlassesPreviewRendering {
  private(set) var images: [CGImage?] = []
  func renderPreview(_ image: CGImage?) { images.append(image) }
  var last: CGImage?? { images.last }
}

/// Stands in for the main queue: work runs only when the test drains it.
final class ManualMainQueue {
  private let lock = NSLock()
  private var work: [() -> Void] = []
  var pending: Int { lock.locked { work.count } }
  func enqueue(_ block: @escaping () -> Void) { lock.locked { work.append(block) } }
  func drain() {
    let blocks: [() -> Void] = lock.locked {
      defer { work = [] }
      return work
    }
    blocks.forEach { $0() }
  }
}

/// A preview sink that counts what the session controller sends it.
final class RecordingPreview: GlassesPreviewPublishing {
  private let lock = NSLock()
  private var published = 0
  private var clears = 0
  var wantsFrames = true
  var hasRenderers: Bool { lock.locked { wantsFrames } }
  func publish(_ image: CGImage) { lock.locked { published += 1 } }
  func clear() { lock.locked { clears += 1 } }
  var publishedCount: Int { lock.locked { published } }
  var clearCount: Int { lock.locked { clears } }
}

func makeImage(width: Int = 8, height: Int = 8, gray: UInt8 = 128) -> CGImage {
  let context = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  )!
  context.setFillColor(CGColor(gray: CGFloat(gray) / 255, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  return context.makeImage()!
}

/// Compressed HEVC samples from the 2 s, 7 fps glasses fixture.
func fixtureSamples() throws -> [CMSampleBuffer] {
  let url = try XCTUnwrap(Bundle.module.url(forResource: "glasses-504x896-7fps", withExtension: "mp4", subdirectory: "Fixtures"))
  let asset = AVURLAsset(url: url)
  let reader = try AVAssetReader(asset: asset)
  let track = try XCTUnwrap(asset.tracks(withMediaType: .video).first)
  let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
  output.alwaysCopiesSampleData = false
  reader.add(output)
  XCTAssertTrue(reader.startReading())
  var samples: [CMSampleBuffer] = []
  while let sample = output.copyNextSampleBuffer() {
    if CMSampleBufferGetNumSamples(sample) > 0 { samples.append(sample) }
  }
  return samples
}

final class GlassesPreviewSinkTests: XCTestCase {
  func testCoalescesFramesSoTheMainThreadNeverBacksUp() {
    let main = ManualMainQueue()
    let sink = GlassesPreviewSink(deliverOnMain: main.enqueue)
    let view = RecordingRenderer()
    sink.attach(view)
    XCTAssertEqual(view.images.count, 1, "a new view draws the current frame (none) at once")

    // 24 frames arrive while the main thread is busy: one hop is queued, the rest replace each other.
    let frames = (0..<24).map { makeImage(gray: UInt8($0 * 10)) }
    for frame in frames { sink.publish(frame) }
    XCTAssertEqual(main.pending, 1)
    main.drain()
    XCTAssertEqual(view.images.count, 2)
    XCTAssertTrue(view.last! === frames.last!, "only the newest frame is drawn")
    XCTAssertEqual(sink.statistics, .init(published: 24, delivered: 1, coalesced: 23))

    // Once drawn, the next frame schedules a new hop.
    sink.publish(frames[0])
    XCTAssertEqual(main.pending, 1)
    main.drain()
    XCTAssertTrue(view.last! === frames[0])
  }

  func testDeliversEveryFrameWhenTheMainThreadKeepsUp() {
    let main = ManualMainQueue()
    let sink = GlassesPreviewSink(deliverOnMain: main.enqueue)
    let view = RecordingRenderer()
    sink.attach(view)
    for i in 0..<24 {
      sink.publish(makeImage(gray: UInt8(i)))
      main.drain()
    }
    XCTAssertEqual(view.images.count, 25)
    XCTAssertEqual(sink.statistics.coalesced, 0)
  }

  func testClearBlanksEveryViewAndNewViewsStartBlank() {
    let main = ManualMainQueue()
    let sink = GlassesPreviewSink(deliverOnMain: main.enqueue)
    let a = RecordingRenderer()
    let b = RecordingRenderer()
    sink.attach(a)
    sink.attach(b)
    sink.publish(makeImage())
    main.drain()
    XCTAssertNotNil(a.last!)
    XCTAssertNotNil(sink.currentImage)

    sink.publish(makeImage())
    sink.clear() // stop() while a frame is still on its way to the main thread
    main.drain()
    XCTAssertNil(a.last!, "no stale camera image after stop")
    XCTAssertNil(b.last!)
    XCTAssertNil(sink.currentImage)
    let late = RecordingRenderer()
    sink.attach(late)
    XCTAssertEqual(late.images.count, 1)
    XCTAssertNil(late.last!)
  }

  func testHoldsViewsWeaklyAndDetachesCleanly() {
    let main = ManualMainQueue()
    let sink = GlassesPreviewSink(deliverOnMain: main.enqueue)
    weak var released: RecordingRenderer?
    autoreleasepool {
      let view = RecordingRenderer()
      released = view
      sink.attach(view)
      XCTAssertTrue(sink.hasRenderers)
    }
    XCTAssertNil(released, "the sink must not keep an unmounted view alive")
    XCTAssertFalse(sink.hasRenderers)

    let kept = RecordingRenderer()
    sink.attach(kept)
    sink.attach(kept)
    XCTAssertEqual(sink.rendererCount, 1)
    sink.detach(kept)
    sink.detach(kept)
    XCTAssertFalse(sink.hasRenderers)
    sink.publish(makeImage())
    main.drain()
    XCTAssertEqual(kept.images.count, 2, "a detached view gets no more frames")
  }

  func testPublishingFromManyThreadsIsSafe() {
    let sink = GlassesPreviewSink(deliverOnMain: { DispatchQueue.main.async(execute: $0) })
    let view = RecordingRenderer()
    sink.attach(view)
    let image = makeImage()
    DispatchQueue.concurrentPerform(iterations: 500) { i in
      if i % 50 == 0 { sink.clear() } else { sink.publish(image) }
    }
    let drained = expectation(description: "main queue drained")
    DispatchQueue.main.async { drained.fulfill() }
    wait(for: [drained], timeout: 5)
    XCTAssertEqual(sink.statistics.published, 490)
    XCTAssertGreaterThan(view.images.count, 1)
  }
}

final class PreviewPipelineTests: XCTestCase {
  func testSamplerDeliversEveryDecodedFrameToThePreviewWhileJPEGsStayAtTwoFps() throws {
    let samples = try fixtureSamples()
    let sampler = HEVCFrameSampler(config: .init(maxFps: 2, maxDimension: 768, quality: 0.6))
    var previews: [CGImage] = []
    sampler.onDecodedFrame = { previews.append($0) }
    var jpegs: [JPEGFrame] = []
    for (i, sample) in samples.enumerated() {
      if let frame = sampler.process(sample, capturedAtMs: Double(i) * 1000 / 7) { jpegs.append(frame) }
    }
    sampler.invalidate()
    XCTAssertEqual(sampler.decodeErrors, 0)
    XCTAssertEqual(previews.count, samples.count, "every decoded frame reaches the preview")
    XCTAssertEqual(sampler.previewFrames, samples.count)
    XCTAssertEqual(previews.first?.width, 504)
    XCTAssertEqual(previews.first?.height, 896)
    XCTAssertLessThanOrEqual(jpegs.count, 4, "model frames stay capped at jpegMaxFps")
    XCTAssertGreaterThanOrEqual(jpegs.count, 3)
    XCTAssertEqual(jpegs.first?.width, 432)
    XCTAssertEqual(jpegs.first?.height, 768)
  }

  func testSamplerSkipsPreviewImagesWhenNoViewIsShowing() throws {
    let samples = try fixtureSamples()
    let sampler = HEVCFrameSampler()
    var previews = 0
    sampler.onDecodedFrame = { _ in previews += 1 }
    sampler.wantsDecodedFrames = { false }
    var jpegs = 0
    for (i, sample) in samples.enumerated() where sampler.process(sample, capturedAtMs: Double(i) * 1000 / 7) != nil { jpegs += 1 }
    XCTAssertEqual(previews, 0)
    XCTAssertEqual(sampler.decodedFrames, samples.count)
    XCTAssertGreaterThanOrEqual(jpegs, 3)
  }

  func testDefaultStreamRateIs24FpsWithModelJPEGsAt2Fps() {
    let options = GlassesStartOptions()
    XCTAssertEqual(options.streamFrameRate, 24)
    XCTAssertEqual(options.jpegMaxFps, 2)
    XCTAssertEqual(GlassesStartOptions(dictionary: ["streamFrameRate": 7]).streamFrameRate, 7)
  }

  func testSessionStreamsDecodedFramesToThePreviewAndClearsItOnStop() async throws {
    let log = CallLog()
    let clock = FakeClock()
    let camera = FakeCamera(log: log, clock: clock)
    let preview = RecordingPreview()
    let recorder = EmissionRecorder()
    let controller = GlassesSessionController(
      audioSession: FakeAudioSession(log: log, route: glassesRoute),
      audio: FakeVoiceAudio(log: log),
      camera: camera,
      clock: clock,
      preview: preview,
      emit: { recorder.record($0) }
    )
    try await controller.start(options: GlassesStartOptions())
    let handlers = try XCTUnwrap(camera.handlers)
    let samples = try fixtureSamples()
    for sample in samples { handlers.onFrame(sample) }
    try await waitUntil { preview.publishedCount == samples.count }
    let jpegs = recorder.all.filter { if case .videoFrame = $0 { return true } else { return false } }.count
    XCTAssertLessThanOrEqual(jpegs, 4)

    let clearsBefore = preview.clearCount
    controller.stop(reason: "requested")
    XCTAssertGreaterThan(preview.clearCount, clearsBefore, "stop() blanks the preview at once")
    try await waitUntil { preview.clearCount >= clearsBefore + 2 }
    // Frames that arrive after stop never reach the preview.
    for sample in samples.prefix(3) { handlers.onFrame(sample) }
    try await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertEqual(preview.publishedCount, samples.count)
  }

  func testSessionSkipsPreviewWorkWhenNoViewIsMounted() async throws {
    let log = CallLog()
    let clock = FakeClock()
    let camera = FakeCamera(log: log, clock: clock)
    let preview = RecordingPreview()
    preview.wantsFrames = false
    let recorder = EmissionRecorder()
    let controller = GlassesSessionController(
      audioSession: FakeAudioSession(log: log, route: glassesRoute),
      audio: FakeVoiceAudio(log: log),
      camera: camera,
      clock: clock,
      preview: preview,
      emit: { recorder.record($0) }
    )
    try await controller.start(options: GlassesStartOptions())
    let handlers = try XCTUnwrap(camera.handlers)
    for sample in try fixtureSamples() { handlers.onFrame(sample) }
    try await waitUntil { recorder.all.contains { if case .videoFrame = $0 { return true } else { return false } } }
    try await Task.sleep(nanoseconds: 200_000_000)
    XCTAssertEqual(preview.publishedCount, 0)
    controller.stop(reason: "requested")
  }

  private func waitUntil(timeout: TimeInterval = 5, _ condition: @escaping () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      if Date() > deadline { XCTFail("timed out"); return }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
  }
}

final class AudioRouteChangeTests: XCTestCase {
  /// Bluetooth HFP flips the input between 48, 24 and 16 kHz (and mono/stereo
  /// on some routes). One converter must follow every switch without failing.
  func testConverterFollowsSampleRateAndChannelChanges() throws {
    let converter = PCMConverter(outputFormat: PCM.int16Format(sampleRate: PCM.micSampleRate))
    let inputs: [(AVAudioFormat, AVAudioFrameCount)] = [
      (AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!, 4800),
      (PCM.floatFormat(sampleRate: 16_000), 1600),
      (PCM.int16Format(sampleRate: 24_000), 2400),
      (PCM.floatFormat(sampleRate: 48_000), 4800),
    ]
    for (format, frames) in inputs {
      for _ in 0..<5 {
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        let out = try converter.convert(buffer)
        XCTAssertEqual(out.format.sampleRate, PCM.micSampleRate)
        XCTAssertEqual(out.format.channelCount, 1)
        // 100 ms in, about 100 ms (1600 frames) out once the resampler is primed.
        XCTAssertLessThanOrEqual(Double(out.frameLength), 1700, "\(format)")
      }
      converter.reset()
    }
  }

  func testConfigurationChangeReinstallsTheMicTapAndRestartsTheEngine() throws {
    let engine = VoiceAudioEngine()
    let chunkLock = NSLock()
    var chunks: [Data] = []
    do {
      try engine.start(micChunkMs: 20) { chunk in chunkLock.locked { chunks.append(chunk) } }
    } catch {
      throw XCTSkip("no audio hardware in this environment: \(error)")
    }
    defer { engine.stop() }
    guard engine.isRunning else { throw XCTSkip("the audio engine did not start here") }
    let tapBefore = engine.tapFormat
    XCTAssertEqual(engine.micActive, tapBefore != nil)

    // Real AVAudioEngineConfigurationChange notifications can also arrive on CI
    // simulators while this runs; they take the same recovery path, so count
    // relative to a baseline.
    let reportLock = NSLock()
    var reports: [Error?] = []
    engine.onConfigurationChange = { error in reportLock.locked { reports.append(error) } }
    let before = engine.configurationChanges
    engine.simulateConfigurationChangeForTesting()
    engine.simulateConfigurationChangeForTesting()

    XCTAssertGreaterThanOrEqual(engine.configurationChanges, before + 2)
    let seen = reportLock.locked { reports }
    XCTAssertGreaterThanOrEqual(seen.count, 2)
    XCTAssertTrue(seen.allSatisfy { $0 == nil }, "\(seen)")
    XCTAssertTrue(engine.isRunning)
    // CI simulators without audio hardware can stop the engine again with a real
    // configuration change; the same handler restarts it from the notification thread.
    let deadline = Date().addingTimeInterval(5)
    while !engine.engineIsRunningForTesting && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    XCTAssertTrue(engine.engineIsRunningForTesting, "the engine is running again on the new route")
    XCTAssertTrue(engine.isLockFreeForTesting, "recovery must not leave the state lock held")
    if engine.micActive {
      let format = try XCTUnwrap(engine.tapFormat)
      XCTAssertGreaterThan(format.sampleRate, 0)
      XCTAssertGreaterThan(format.channelCount, 0)
    }

    // The chunk path still flows after the converter was replaced.
    chunkLock.locked { chunks.removeAll() }
    engine.injectMicPCM16(Data(count: 640 * 3))
    XCTAssertGreaterThanOrEqual(chunkLock.locked { chunks.count }, 3)

    // After stop(), a late configuration change does nothing.
    engine.stop()
    let afterStop = engine.configurationChanges
    engine.simulateConfigurationChangeForTesting()
    XCTAssertEqual(engine.configurationChanges, afterStop)
    XCTAssertFalse(engine.isRunning)
    XCTAssertTrue(engine.isLockFreeForTesting)
  }

  func testStopDuringConfigurationChangeNeverRestartsAStoppedEngine() throws {
    let engine = VoiceAudioEngine()
    do {
      try engine.start(micChunkMs: 20) { _ in }
    } catch {
      throw XCTSkip("no audio hardware in this environment: \(error)")
    }
    // A host that stops the session from the change callback must not deadlock.
    let stopped = expectation(description: "stopped from callback")
    stopped.assertForOverFulfill = false // a real route-change notification may also call back
    engine.onConfigurationChange = { [weak engine] _ in
      engine?.stop()
      stopped.fulfill()
    }
    DispatchQueue.global().async { engine.simulateConfigurationChangeForTesting() }
    wait(for: [stopped], timeout: 5)
    XCTAssertFalse(engine.isRunning)
    XCTAssertFalse(engine.engineIsRunningForTesting)
    XCTAssertTrue(engine.isLockFreeForTesting)
  }
}
