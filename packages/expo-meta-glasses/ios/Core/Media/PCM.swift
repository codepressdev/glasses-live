import AVFoundation
import Foundation

enum PCM {
  /// Microphone uplink: 16 kHz mono PCM16 (protocol v1 `0x01`).
  static let micSampleRate: Double = 16_000
  /// Reply downlink: 24 kHz mono PCM16 (protocol v1 `0x11`).
  static let playbackSampleRate: Double = 24_000

  static func int16Format(sampleRate: Double) -> AVAudioFormat {
    return AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true)!
  }

  static func floatFormat(sampleRate: Double) -> AVAudioFormat {
    return AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!
  }

  /// Little-endian PCM16 bytes of a mono Int16 buffer.
  static func data(fromInt16 buffer: AVAudioPCMBuffer) -> Data {
    guard let channel = buffer.int16ChannelData, buffer.frameLength > 0 else { return Data() }
    return Data(bytes: channel[0], count: Int(buffer.frameLength) * MemoryLayout<Int16>.size)
  }

  /// A mono Float32 buffer from little-endian PCM16 bytes.
  static func floatBuffer(fromPCM16 data: Data, sampleRate: Double) -> AVAudioPCMBuffer? {
    let frames = data.count / MemoryLayout<Int16>.size
    guard frames > 0,
          let buffer = AVAudioPCMBuffer(pcmFormat: floatFormat(sampleRate: sampleRate), frameCapacity: AVAudioFrameCount(frames)),
          let out = buffer.floatChannelData?[0]
    else { return nil }
    data.withUnsafeBytes { raw in
      for i in 0..<frames {
        let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
        out[i] = Float(sample) / 32768
      }
    }
    buffer.frameLength = AVAudioFrameCount(frames)
    return buffer
  }

  /// A mono Int16 buffer from little-endian PCM16 bytes.
  static func int16Buffer(fromPCM16 data: Data, sampleRate: Double) -> AVAudioPCMBuffer? {
    let frames = data.count / MemoryLayout<Int16>.size
    guard frames > 0,
          let buffer = AVAudioPCMBuffer(pcmFormat: int16Format(sampleRate: sampleRate), frameCapacity: AVAudioFrameCount(frames)),
          let out = buffer.int16ChannelData?[0]
    else { return nil }
    data.withUnsafeBytes { raw in
      for i in 0..<frames {
        out[i] = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
      }
    }
    buffer.frameLength = AVAudioFrameCount(frames)
    return buffer
  }
}

/// Streaming sample-rate / format conversion to mono at a fixed rate. Keeps
/// resampler state across calls so chunk boundaries stay click-free.
final class PCMConverter {
  let outputFormat: AVAudioFormat
  private var converter: AVAudioConverter?
  private var inputFormat: AVAudioFormat?

  init(outputFormat: AVAudioFormat) {
    self.outputFormat = outputFormat
  }

  /// Converts one buffer. With `flush`, also drains the resampler's held-back
  /// tail (use for one-shot conversions; the converter is reset afterwards).
  func convert(_ input: AVAudioPCMBuffer, flush: Bool = false) throws -> AVAudioPCMBuffer {
    if input.frameLength == 0 {
      return AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: 1)!
    }
    if converter == nil || inputFormat != input.format {
      guard let made = AVAudioConverter(from: input.format, to: outputFormat) else {
        throw GlassesError.audioEngine("Unsupported audio format: \(input.format)")
      }
      if input.format.channelCount > 1 {
        // Keep the first (voice-processed) channel rather than averaging.
        made.channelMap = [0]
      }
      converter = made
      inputFormat = input.format
    }
    guard let converter = converter else { throw GlassesError.audioEngine("No audio converter") }

    let ratio = outputFormat.sampleRate / input.format.sampleRate
    let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 4096
    guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else {
      throw GlassesError.audioEngine("Could not allocate an audio buffer")
    }
    var consumed = false
    var conversionError: NSError?
    let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
      if consumed {
        inputStatus.pointee = flush ? .endOfStream : .noDataNow
        return nil
      }
      consumed = true
      inputStatus.pointee = .haveData
      return input
    }
    if status == .error {
      throw GlassesError.audioEngine("Audio conversion failed: \(conversionError?.localizedDescription ?? "unknown")")
    }
    if flush { converter.reset() }
    return output
  }

  func reset() {
    converter?.reset()
  }
}

/// Collects PCM16 bytes and hands them out in fixed-size chunks.
final class PCMChunker {
  let chunkBytes: Int
  private var pending = Data()

  init(sampleRate: Double, chunkMs: Int) {
    let frames = max(1, Int((sampleRate * Double(chunkMs) / 1000).rounded()))
    chunkBytes = frames * MemoryLayout<Int16>.size
  }

  func append(_ data: Data) -> [Data] {
    pending.append(data)
    var chunks: [Data] = []
    while pending.count >= chunkBytes {
      chunks.append(Data(pending.prefix(chunkBytes)))
      pending.removeFirst(chunkBytes)
    }
    return chunks
  }

  /// Whatever is left, as a final short chunk.
  func drain() -> Data? {
    guard !pending.isEmpty else { return nil }
    defer { pending = Data() }
    return pending
  }
}

/// Streaming linear-interpolation resampler for mono Float32. Unlike
/// `AVAudioConverter` it holds back at most one input sample, so the end of a
/// reply is never clipped. Plenty for speech between 16/24/48 kHz.
final class LinearResampler {
  let inputRate: Double
  let outputRate: Double
  private let step: Double
  /// Next output position, in input-sample units since the stream began.
  private var position: Double = 0
  /// Stream index of the first sample of the next input chunk.
  private var start: Int = 0
  private var previous: Float?

  init(inputRate: Double, outputRate: Double) {
    self.inputRate = inputRate
    self.outputRate = outputRate
    step = inputRate / outputRate
  }

  func process(_ input: [Float]) -> [Float] {
    guard !input.isEmpty else { return [] }
    let count = input.count
    var out: [Float] = []
    out.reserveCapacity(Int(Double(count) / step) + 2)
    while true {
      let local = position - Double(start)
      if local > Double(count - 1) { break }
      let index = Int(local.rounded(.down))
      let fraction = Float(local - Double(index))
      let a = index < 0 ? (previous ?? input[0]) : input[index]
      let b = index + 1 < count ? input[index + 1] : a
      out.append(a + (b - a) * fraction)
      position += step
    }
    previous = input[count - 1]
    start += count
    return out
  }

  func reset() {
    position = 0
    start = 0
    previous = nil
  }
}
