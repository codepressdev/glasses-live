import AVFoundation
import Foundation
import QuartzCore
import os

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

/// A tiny lock that is safe to take briefly on the audio render thread.
final class UnfairLock {
  private let pointer: UnsafeMutablePointer<os_unfair_lock>

  init() {
    pointer = .allocate(capacity: 1)
    pointer.initialize(to: os_unfair_lock())
  }

  deinit {
    pointer.deinitialize(count: 1)
    pointer.deallocate()
  }

  @inline(__always)
  func locked<T>(_ body: () throws -> T) rethrows -> T {
    os_unfair_lock_lock(pointer)
    defer { os_unfair_lock_unlock(pointer) }
    return try body()
  }
}

/// Reply audio player: mono PCM16 in, pulled by an `AVAudioSourceNode` on the
/// render thread. Because this queue hands every frame to the renderer itself,
/// `playedMs` is exact: it is the audio already given to the output (what the
/// user hears), not an estimate from clocks. A flush empties the queue under
/// the same lock the renderer uses, so the very next render cycle is silent.
final class PCMPlaybackQueue {
  let sampleRate: Double
  let format: AVAudioFormat
  private(set) var node: AVAudioSourceNode!

  private let lock = UnfairLock()
  /// Queued chunks (Float32 mono at `sampleRate`), consumed from `head`.
  private var chunks: [[Float]] = []
  private var head = 0
  private var offsetInHead = 0
  private var queuedFrames: Int64 = 0
  private var playedFrames: Int64 = 0
  private var resamplers: [Double: LinearResampler] = [:]

  init(engine: AVAudioEngine, sampleRate: Double = PCM.playbackSampleRate) {
    self.sampleRate = sampleRate
    self.format = PCM.floatFormat(sampleRate: sampleRate)
    node = AVAudioSourceNode(format: format) { [unowned self] isSilence, _, frameCount, audioBufferList in
      self.render(isSilence: isSilence, frameCount: Int(frameCount), audioBufferList: audioBufferList)
    }
    engine.attach(node)
    engine.connect(node, to: engine.mainMixerNode, format: format)
  }

  /// Queues PCM16 audio. Audio at another rate is resampled to the queue rate.
  @discardableResult
  func enqueue(pcm16 data: Data, sampleRate inputRate: Double) throws -> Int {
    guard inputRate > 0,
          let buffer = PCM.floatBuffer(fromPCM16: data, sampleRate: inputRate),
          let channel = buffer.floatChannelData?[0]
    else { return 0 }
    var samples = Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    if inputRate != sampleRate {
      let resampler = resamplers[inputRate] ?? LinearResampler(inputRate: inputRate, outputRate: sampleRate)
      resamplers[inputRate] = resampler
      samples = resampler.process(samples)
    }
    let frames = samples.count
    guard frames > 0 else { return 0 }
    lock.locked {
      // Compact consumed chunks here, off the render thread.
      if head > 32 {
        chunks.removeFirst(head)
        head = 0
      }
      chunks.append(samples)
      queuedFrames += Int64(frames)
    }
    return frames
  }

  private func render(
    isSilence: UnsafeMutablePointer<ObjCBool>,
    frameCount: Int,
    audioBufferList: UnsafeMutablePointer<AudioBufferList>
  ) -> OSStatus {
    let buffers = UnsafeMutableAudioBufferListPointer(audioBufferList)
    guard let first = buffers.first, let out = first.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
    var written = 0
    lock.locked {
      while written < frameCount && head < chunks.count {
        let chunk = chunks[head]
        let take = min(frameCount - written, chunk.count - offsetInHead)
        chunk.withUnsafeBufferPointer { source in
          (out + written).update(from: source.baseAddress! + offsetInHead, count: take)
        }
        written += take
        offsetInHead += take
        if offsetInHead >= chunk.count {
          head += 1
          offsetInHead = 0
        }
      }
      playedFrames += Int64(written)
      queuedFrames -= Int64(written)
    }
    if written < frameCount {
      (out + written).update(repeating: 0, count: frameCount - written)
    }
    // Mono format: any extra buffers get the same samples.
    for index in 1..<max(1, buffers.count) {
      if let other = buffers[index].mData?.assumingMemoryBound(to: Float.self) {
        other.update(from: out, count: frameCount)
      }
    }
    isSilence.pointee = ObjCBool(written == 0)
    return noErr
  }

  func state() -> PlaybackState {
    let (played, queued) = lock.locked { (playedFrames, queuedFrames) }
    return PlaybackState(playedMs: ms(played), queuedMs: ms(queued), playing: queued > 0)
  }

  /// Barge-in: drops everything queued so the next render cycle is silent, and
  /// returns how much was heard since the previous flush. Counters restart.
  func flush() -> PlaybackFlushResult {
    let started = CACurrentMediaTime()
    let (played, dropped) = lock.locked { () -> (Int64, Int64) in
      let result = (playedFrames, queuedFrames)
      chunks.removeAll(keepingCapacity: true)
      head = 0
      offsetInHead = 0
      playedFrames = 0
      queuedFrames = 0
      return result
    }
    for resampler in resamplers.values { resampler.reset() }
    let latency = (CACurrentMediaTime() - started) * 1000
    return PlaybackFlushResult(playedMs: ms(played), droppedMs: ms(dropped), flushLatencyMs: latency)
  }

  func stop() {
    _ = flush()
  }

  private func ms(_ frames: Int64) -> Double {
    return Double(frames) / sampleRate * 1000
  }
}
