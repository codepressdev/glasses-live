import AVFoundation
import Foundation
import QuartzCore

struct PlaybackFlushResult: Equatable {
  /// Reply audio actually rendered since the previous flush, in ms.
  var playedMs: Double
  /// Queued reply audio discarded by this flush, in ms.
  var droppedMs: Double
  /// Time the flush itself took, in ms.
  var flushLatencyMs: Double

  func payload() -> [String: Any] {
    return ["playedMs": playedMs.rounded(), "droppedMs": droppedMs.rounded(), "flushLatencyMs": flushLatencyMs]
  }
}

struct PlaybackState: Equatable {
  var playedMs: Double
  var queuedMs: Double
  var playing: Bool

  func payload() -> [String: Any] {
    return ["playedMs": playedMs.rounded(), "queuedMs": queuedMs.rounded(), "playing": playing]
  }
}

/// Reply audio player: mono PCM16 in, scheduled on an `AVAudioPlayerNode`
/// attached to the given engine. Tracks exactly how much audio has been
/// rendered so a barge-in flush can report `playedMs` (what the user heard)
/// for transcript truncation.
///
/// Accounting: buffers form "segments" of back-to-back audio. When the queue
/// drains and new audio arrives later, a new segment starts at the player's
/// current sample time. Played audio = finished segments + the rendered part
/// of the current one. Accurate to one render cycle.
final class PCMPlaybackQueue {
  let sampleRate: Double
  let format: AVAudioFormat
  let player = AVAudioPlayerNode()

  private weak var engine: AVAudioEngine?
  private let lock = NSLock()
  private var completedFrames: Int64 = 0
  private var segmentStart: Int64 = 0
  private var segmentFrames: Int64 = 0
  private var resamplers: [Double: PCMConverter] = [:]

  init(engine: AVAudioEngine, sampleRate: Double = PCM.playbackSampleRate) {
    self.engine = engine
    self.sampleRate = sampleRate
    self.format = PCM.floatFormat(sampleRate: sampleRate)
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: format)
  }

  /// Queues PCM16 audio. Audio at another rate is resampled to the queue rate.
  @discardableResult
  func enqueue(pcm16 data: Data, sampleRate inputRate: Double) throws -> Int {
    guard var buffer = PCM.floatBuffer(fromPCM16: data, sampleRate: inputRate) else { return 0 }
    if inputRate != sampleRate {
      let converter = resamplers[inputRate] ?? PCMConverter(outputFormat: format)
      resamplers[inputRate] = converter
      buffer = try converter.convert(buffer)
    }
    let frames = Int64(buffer.frameLength)
    guard frames > 0 else { return 0 }

    lock.lock()
    if player.isPlaying, let now = currentSampleTime() {
      if segmentFrames == 0 {
        segmentStart = now
      } else if now >= segmentStart + segmentFrames {
        // The previous segment finished; this audio starts a new one now.
        completedFrames += segmentFrames
        segmentStart = now
        segmentFrames = 0
      }
    } else {
      // A stopped player restarts its sample clock at zero on play().
      completedFrames += segmentFrames
      segmentStart = 0
      segmentFrames = 0
    }
    segmentFrames += frames
    lock.unlock()

    player.scheduleBuffer(buffer, completionHandler: nil)
    if !player.isPlaying, engine?.isRunning == true {
      player.play()
    }
    return Int(frames)
  }

  func state() -> PlaybackState {
    lock.lock()
    defer { lock.unlock() }
    let played = playedFramesLocked()
    let total = completedFrames + segmentFrames
    return PlaybackState(
      playedMs: ms(played),
      queuedMs: ms(max(0, total - played)),
      playing: player.isPlaying && total > played
    )
  }

  /// Barge-in: drops everything queued, silences the player immediately and
  /// returns how much was heard since the previous flush. Counters restart.
  func flush() -> PlaybackFlushResult {
    let started = CACurrentMediaTime()
    lock.lock()
    let played = playedFramesLocked()
    let total = completedFrames + segmentFrames
    completedFrames = 0
    segmentStart = 0
    segmentFrames = 0
    lock.unlock()
    // stop() discards every scheduled buffer and resets the player's clock.
    player.stop()
    for converter in resamplers.values { converter.reset() }
    let latency = (CACurrentMediaTime() - started) * 1000
    return PlaybackFlushResult(playedMs: ms(played), droppedMs: ms(max(0, total - played)), flushLatencyMs: latency)
  }

  func stop() {
    _ = flush()
  }

  private func playedFramesLocked() -> Int64 {
    guard segmentFrames > 0 else { return completedFrames }
    let now = currentSampleTime() ?? segmentStart
    let inSegment = min(max(0, now - segmentStart), segmentFrames)
    return completedFrames + inSegment
  }

  private func currentSampleTime() -> Int64? {
    guard let nodeTime = player.lastRenderTime, nodeTime.isSampleTimeValid,
          let playerTime = player.playerTime(forNodeTime: nodeTime), playerTime.isSampleTimeValid
    else { return nil }
    return Int64(playerTime.sampleTime)
  }

  private func ms(_ frames: Int64) -> Double {
    return Double(frames) / sampleRate * 1000
  }
}
