import AVFoundation
import XCTest
@testable import MetaGlassesCore

/// Drives the real `AVAudioPlayerNode` path through an offline-rendering
/// engine, so "how much was played" is measured in rendered samples rather
/// than wall-clock guesses.
final class PlaybackFlushTests: XCTestCase {
  private let rate = PCM.playbackSampleRate
  private let quantum: AVAudioFrameCount = 240  // 10 ms at 24 kHz

  private func makeEngine() throws -> (AVAudioEngine, PCMPlaybackQueue, AVAudioPCMBuffer) {
    let engine = AVAudioEngine()
    let format = PCM.floatFormat(sampleRate: rate)
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
    let queue = PCMPlaybackQueue(engine: engine, sampleRate: rate)
    try engine.start()
    let out = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: 4096)!
    return (engine, queue, out)
  }

  private func tone(ms: Double, sampleRate: Double = 24_000) -> Data {
    let frames = Int(sampleRate * ms / 1000)
    var data = Data(capacity: frames * 2)
    for i in 0..<frames {
      let sample = Int16(sin(Double(i) * 2 * .pi * 440 / sampleRate) * 16_000)
      withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
    }
    return data
  }

  /// Renders `ms` of output; returns the peak absolute sample.
  @discardableResult
  private func render(_ engine: AVAudioEngine, _ out: AVAudioPCMBuffer, ms: Double) throws -> Float {
    var remaining = Int(rate * ms / 1000)
    var peak: Float = 0
    while remaining > 0 {
      let frames = min(AVAudioFrameCount(remaining), quantum)
      let status = try engine.renderOffline(frames, to: out)
      XCTAssertEqual(status, .success)
      if let samples = out.floatChannelData?[0] {
        for i in 0..<Int(out.frameLength) { peak = max(peak, abs(samples[i])) }
      }
      remaining -= Int(frames)
    }
    return peak
  }

  func testFlushStopsAudioWithin100msAndReportsPlayedMs() throws {
    let (engine, queue, out) = try makeEngine()
    defer { engine.stop() }

    // Two seconds of reply audio, in 100 ms chunks like a streaming TTS.
    for _ in 0..<20 { try queue.enqueue(pcm16: tone(ms: 100), sampleRate: rate) }
    let peakBefore = try render(engine, out, ms: 750)
    XCTAssertGreaterThan(peakBefore, 0.1, "the reply should be audible before the flush")

    let before = queue.state()
    XCTAssertEqual(before.playedMs, 750, accuracy: 15)
    XCTAssertEqual(before.queuedMs, 1250, accuracy: 15)

    let result = queue.flush()
    XCTAssertLessThan(result.flushLatencyMs, 100, "flush must complete well under 100 ms")
    XCTAssertEqual(result.playedMs, 750, accuracy: 15, "playedMs must match the audio actually rendered")
    XCTAssertEqual(result.droppedMs, 1250, accuracy: 15)
    XCTAssertEqual(result.playedMs + result.droppedMs, 2000, accuracy: 1)

    // Within the next render cycle (10 ms), output is silent.
    let peakAfter = try render(engine, out, ms: 100)
    XCTAssertLessThan(peakAfter, 0.0001, "no reply audio may play after a flush")

    // Counters restart for the next reply.
    XCTAssertEqual(queue.state().playedMs, 0)
    XCTAssertEqual(queue.state().queuedMs, 0)
  }

  func testPlayedMsAccumulatesAcrossGapsAndResamples() throws {
    let (engine, queue, out) = try makeEngine()
    defer { engine.stop() }

    try queue.enqueue(pcm16: tone(ms: 200), sampleRate: rate)
    try render(engine, out, ms: 400)  // plays 200 ms, then 200 ms of silence
    XCTAssertEqual(queue.state().playedMs, 200, accuracy: 15)
    XCTAssertEqual(queue.state().queuedMs, 0, accuracy: 15)

    // 16 kHz input is resampled to the 24 kHz player.
    try queue.enqueue(pcm16: tone(ms: 300, sampleRate: 16_000), sampleRate: 16_000)
    try render(engine, out, ms: 100)
    let result = queue.flush()
    XCTAssertEqual(result.playedMs, 300, accuracy: 25)
    XCTAssertEqual(result.playedMs + result.droppedMs, 500, accuracy: 25)
  }

  func testFlushWithNothingQueuedIsHarmless() throws {
    let (engine, queue, _) = try makeEngine()
    defer { engine.stop() }
    let result = queue.flush()
    XCTAssertEqual(result.playedMs, 0)
    XCTAssertEqual(result.droppedMs, 0)
  }
}
