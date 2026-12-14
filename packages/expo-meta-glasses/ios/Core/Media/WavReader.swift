import AVFoundation
import Foundation

/// Minimal in-memory RIFF/WAVE parser for Debug audio injection: PCM 16/24/32-bit
/// integer or 32-bit float, any channel count and sample rate. Reads only; never writes.
enum WavReader {
  struct Audio {
    let buffer: AVAudioPCMBuffer
    var durationMs: Double { Double(buffer.frameLength) / buffer.format.sampleRate * 1000 }
  }

  static func parse(_ data: Data) throws -> Audio {
    func fail(_ why: String) -> GlassesError { .invalidArgument("Not a supported WAV file: \(why)") }
    guard data.count >= 12 else { throw fail("too short") }
    let bytes = [UInt8](data)
    func u16(_ o: Int) -> UInt16 { UInt16(bytes[o]) | UInt16(bytes[o + 1]) << 8 }
    func u32(_ o: Int) -> UInt32 { UInt32(u16(o)) | UInt32(u16(o + 2)) << 16 }
    func tag(_ o: Int) -> String { String(bytes: bytes[o..<o + 4], encoding: .ascii) ?? "" }

    guard tag(0) == "RIFF", tag(8) == "WAVE" else { throw fail("missing RIFF/WAVE header") }

    var formatTag: UInt16 = 0
    var channels = 0
    var sampleRate: Double = 0
    var bitsPerSample = 0
    var payload: Range<Int>?
    var offset = 12
    while offset + 8 <= bytes.count {
      let id = tag(offset)
      let size = Int(u32(offset + 4))
      let body = offset + 8
      let end = min(bytes.count, body + size)
      if id == "fmt " {
        guard size >= 16, body + 16 <= bytes.count else { throw fail("short fmt chunk") }
        formatTag = u16(body)
        channels = Int(u16(body + 2))
        sampleRate = Double(u32(body + 4))
        bitsPerSample = Int(u16(body + 14))
        if formatTag == 0xFFFE, size >= 26 {
          // WAVE_FORMAT_EXTENSIBLE: the real format is the sub-format GUID's first two bytes.
          formatTag = u16(body + 24)
        }
      } else if id == "data" {
        payload = body..<end
      }
      offset = body + size + (size & 1)
    }

    guard let payload = payload else { throw fail("no data chunk") }
    guard channels > 0, sampleRate > 0 else { throw fail("bad fmt chunk") }
    let isFloat = formatTag == 3
    guard formatTag == 1 || isFloat else { throw fail("format \(formatTag) is not PCM or float") }
    guard [16, 24, 32].contains(bitsPerSample), !(isFloat && bitsPerSample != 32) else {
      throw fail("\(bitsPerSample)-bit samples")
    }

    let bytesPerFrame = channels * bitsPerSample / 8
    let frames = payload.count / bytesPerFrame
    guard frames > 0,
          let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate,
                                     channels: AVAudioChannelCount(channels), interleaved: false),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
          let out = buffer.floatChannelData
    else { throw fail("no audio frames") }

    for frame in 0..<frames {
      for channel in 0..<channels {
        let o = payload.lowerBound + frame * bytesPerFrame + channel * bitsPerSample / 8
        let value: Float
        switch (bitsPerSample, isFloat) {
        case (16, _):
          value = Float(Int16(bitPattern: u16(o))) / 32768
        case (24, _):
          let raw = Int32(bytes[o]) | Int32(bytes[o + 1]) << 8 | Int32(Int8(bitPattern: bytes[o + 2])) << 16
          value = Float(raw) / 8_388_608
        case (32, true):
          value = Float(bitPattern: u32(o))
        default:
          value = Float(Int32(bitPattern: u32(o))) / 2_147_483_648
        }
        out[channel][frame] = value
      }
    }
    buffer.frameLength = AVAudioFrameCount(frames)
    return Audio(buffer: buffer)
  }

  /// Converts a parsed file to 16 kHz mono PCM16, the microphone format.
  static func micPCM16(from audio: Audio) throws -> Data {
    let converter = PCMConverter(outputFormat: PCM.int16Format(sampleRate: PCM.micSampleRate))
    return PCM.data(fromInt16: try converter.convert(audio.buffer, flush: true))
  }
}
