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

  func convert(_ input: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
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
    let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 64
    guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else {
      throw GlassesError.audioEngine("Could not allocate an audio buffer")
    }
    var consumed = false
    var conversionError: NSError?
    let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
      if consumed {
        inputStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      inputStatus.pointee = .haveData
      return input
    }
    if status == .error {
      throw GlassesError.audioEngine("Audio conversion failed: \(conversionError?.localizedDescription ?? "unknown")")
    }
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
