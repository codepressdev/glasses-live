import AVFoundation
import XCTest
@testable import MetaGlassesCore

final class PCMAndWavTests: XCTestCase {
  private func wav(sampleRate: UInt32, channels: UInt16, bits: UInt16, float: Bool = false, frames: Int) -> Data {
    var d = Data()
    func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    let bytesPerFrame = Int(channels) * Int(bits) / 8
    d.append(contentsOf: Array("RIFF".utf8)); put(UInt32(36 + frames * bytesPerFrame)); d.append(contentsOf: Array("WAVE".utf8))
    d.append(contentsOf: Array("fmt ".utf8)); put(UInt32(16)); put(UInt16(float ? 3 : 1)); put(channels); put(sampleRate)
    put(sampleRate * UInt32(bytesPerFrame)); put(UInt16(bytesPerFrame)); put(bits)
    d.append(contentsOf: Array("LIST".utf8)); put(UInt32(4)); d.append(contentsOf: Array("INFO".utf8))
    d.append(contentsOf: Array("data".utf8)); put(UInt32(frames * bytesPerFrame))
    for i in 0..<frames {
      let value = sin(Double(i) * 2 * .pi * 300 / Double(sampleRate)) * 0.5
      for _ in 0..<channels {
        switch (bits, float) {
        case (16, _): put(Int16(value * 32767))
        case (32, true): put(Float(value).bitPattern)
        default: put(Int32(value * 2_147_483_647))
        }
      }
    }
    return d
  }

  func testParsesStereo48kAndConvertsToMic16kMono() throws {
    let audio = try WavReader.parse(wav(sampleRate: 48_000, channels: 2, bits: 16, frames: 48_000))
    XCTAssertEqual(audio.buffer.format.sampleRate, 48_000)
    XCTAssertEqual(audio.buffer.format.channelCount, 2)
    XCTAssertEqual(audio.durationMs, 1000, accuracy: 0.5)
    let pcm = try WavReader.micPCM16(from: audio)
    // 1 s at 16 kHz × 2 bytes, tail included.
    XCTAssertEqual(Double(pcm.count), 32_000, accuracy: 64)
  }

  func testParsesFloatAndRejectsGarbage() throws {
    let audio = try WavReader.parse(wav(sampleRate: 16_000, channels: 1, bits: 32, float: true, frames: 1600))
    XCTAssertEqual(audio.durationMs, 100, accuracy: 0.5)
    XCTAssertEqual(Double(audio.buffer.floatChannelData![0][40]), sin(40.0 * 2 * .pi * 300 / 16_000) * 0.5, accuracy: 1e-5)
    XCTAssertThrowsError(try WavReader.parse(Data("not a wav file at all".utf8)))
    XCTAssertThrowsError(try WavReader.parse(wav(sampleRate: 16_000, channels: 1, bits: 8, frames: 10)))
  }

  func testChunkerProducesFixedSizeChunks() {
    let chunker = PCMChunker(sampleRate: 16_000, chunkMs: 40)
    XCTAssertEqual(chunker.chunkBytes, 1280)
    XCTAssertEqual(chunker.append(Data(count: 1000)).count, 0)
    let chunks = chunker.append(Data(count: 2000))
    XCTAssertEqual(chunks.map { $0.count }, [1280, 1280])
    XCTAssertEqual(chunker.drain()?.count, 3000 - 2 * 1280)
    XCTAssertNil(chunker.drain())
  }

  func testPCM16RoundTripAndConverter() throws {
    var data = Data()
    for v: Int16 in [0, 1000, -1000, .max, .min] { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    let floats = try XCTUnwrap(PCM.floatBuffer(fromPCM16: data, sampleRate: 24_000))
    XCTAssertEqual(floats.frameLength, 5)
    XCTAssertEqual(floats.floatChannelData![0][1], 1000.0 / 32768, accuracy: 1e-6)
    let ints = try XCTUnwrap(PCM.int16Buffer(fromPCM16: data, sampleRate: 16_000))
    XCTAssertEqual(PCM.data(fromInt16: ints), data)

    let converter = PCMConverter(outputFormat: PCM.int16Format(sampleRate: 16_000))
    let input = AVAudioPCMBuffer(pcmFormat: PCM.floatFormat(sampleRate: 48_000), frameCapacity: 4800)!
    input.frameLength = 4800
    let out = try converter.convert(input, flush: true)
    XCTAssertEqual(Double(out.frameLength), 1600, accuracy: 16)
    XCTAssertEqual(out.format.sampleRate, 16_000)
  }

  func testLinearResamplerIsContinuousAndKeepsTheTail() {
    let input = (0..<4800).map { Float(sin(Double($0) * 2 * .pi * 200 / 16_000)) }
    let whole = LinearResampler(inputRate: 16_000, outputRate: 24_000).process(input)
    XCTAssertEqual(Double(whole.count), 7200, accuracy: 2, "no tail may be held back")

    let chunked = LinearResampler(inputRate: 16_000, outputRate: 24_000)
    var pieces: [Float] = []
    for start in stride(from: 0, to: input.count, by: 333) {
      pieces += chunked.process(Array(input[start..<min(start + 333, input.count)]))
    }
    XCTAssertEqual(pieces.count, whole.count)
    for (a, b) in zip(pieces, whole) { XCTAssertEqual(a, b, accuracy: 1e-5) }
    XCTAssertEqual(LinearResampler(inputRate: 48_000, outputRate: 24_000).process(Array(repeating: 0.5, count: 960)).count, 480)
  }
}
