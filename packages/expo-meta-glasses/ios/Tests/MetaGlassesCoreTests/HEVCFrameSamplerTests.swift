import AVFoundation
import CoreMedia
import ImageIO
import XCTest
@testable import MetaGlassesCore

final class HEVCFrameSamplerTests: XCTestCase {
  /// A 2-second, 504×896, 7 fps HEVC (hvc1) clip: the glasses' default stream shape.
  private func fixtureURL() throws -> URL {
    return try XCTUnwrap(Bundle.module.url(forResource: "glasses-504x896-7fps", withExtension: "mp4", subdirectory: "Fixtures"))
  }

  /// Compressed HEVC samples exactly as a passthrough stream delivers them.
  private func compressedSamples() throws -> [CMSampleBuffer] {
    let asset = AVURLAsset(url: try fixtureURL())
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
    XCTAssertEqual(reader.status, .completed)
    return samples
  }

  func testFixtureIsCompressedHEVC() throws {
    let samples = try compressedSamples()
    XCTAssertEqual(samples.count, 14)
    let format = try XCTUnwrap(CMSampleBufferGetFormatDescription(samples[0]))
    XCTAssertEqual(CMFormatDescriptionGetMediaSubType(format), kCMVideoCodecType_HEVC)
    XCTAssertNil(CMSampleBufferGetImageBuffer(samples[0]), "samples must be compressed, not decoded")
  }

  func testDecodesHEVCToAtMostTwoFpsOfSmallJPEGsWithZeroDiskWrites() throws {
    let samples = try compressedSamples()
    let before = writableFileSnapshot()

    let sampler = HEVCFrameSampler(config: .init(maxFps: 2, maxDimension: 768, quality: 0.6))
    var previews = 0
    sampler.onDecodedFrame = { _ in previews += 1 }
    var frames: [JPEGFrame] = []
    for (i, sample) in samples.enumerated() {
      if let frame = sampler.process(sample, capturedAtMs: Double(i) * 1000 / 7) { frames.append(frame) }
    }
    sampler.invalidate()

    let after = writableFileSnapshot()
    // Files that other processes delete meanwhile are not writes; anything added or changed is.
    let written = after.filter { before[$0.key] != $0.value }
    XCTAssertEqual(written, [:], "decode, preview images and JPEG encode must not create or change any file")
    XCTAssertEqual(previews, samples.count)

    XCTAssertEqual(sampler.decodeErrors, 0)
    XCTAssertEqual(sampler.decodedFrames, 14, "every HEVC frame is decoded to keep the reference chain")
    // 2 s at ≤ 2 fps: never more than 4 frames, and frames are ≥ 0.5 s apart.
    XCTAssertLessThanOrEqual(frames.count, 4)
    XCTAssertGreaterThanOrEqual(frames.count, 3)
    let times = samples.map { CMSampleBufferGetPresentationTimeStamp($0).seconds }
    XCTAssertEqual(times.count, 14)
    for frame in frames {
      XCTAssertLessThanOrEqual(max(frame.width, frame.height), 768)
      XCTAssertEqual(frame.width, 432)
      XCTAssertEqual(frame.height, 768)
      XCTAssertEqual(Array(frame.data.prefix(3)), [0xFF, 0xD8, 0xFF], "must be JPEG")
      // Check the encoded image really has the reported size.
      let source = try XCTUnwrap(CGImageSourceCreateWithData(frame.data as CFData, nil))
      let props = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
      XCTAssertEqual(props[kCGImagePropertyPixelWidth] as? Int, 432)
      XCTAssertEqual(props[kCGImagePropertyPixelHeight] as? Int, 768)
      XCTAssertLessThan(frame.data.count, 200_000)
    }
    XCTAssertEqual(frames.map { $0.seq }, Array(stride(from: 1, through: frames.count, by: 1)))
  }

  func testRespectsSmallerLimitsAndNeverExceedsHardCaps() throws {
    let samples = try compressedSamples()
    let sampler = HEVCFrameSampler(config: .init(maxFps: 30, maxDimension: 2000, quality: 0.5))
    XCTAssertEqual(sampler.config.maxFps, 2)
    XCTAssertEqual(sampler.config.maxDimension, 768)

    let small = HEVCFrameSampler(config: .init(maxFps: 1, maxDimension: 320, quality: 0.5))
    var frames: [JPEGFrame] = []
    for sample in samples {
      if let frame = small.process(sample, capturedAtMs: 0) { frames.append(frame) }
    }
    XCTAssertLessThanOrEqual(frames.count, 2)
    XCTAssertEqual(frames.first?.height, 320)
    XCTAssertEqual(frames.first?.width, 180)
  }

  func testFrameRateGate() {
    var gate = FrameRateGate(maxFps: 2)
    let emitted = (0..<70).map { Double($0) / 7 }.filter { gate.shouldEmit(at: $0) }
    XCTAssertEqual(emitted.count, 18, "10 s of 7 fps at ≤ 2 fps: every 4th frame")
    for (a, b) in zip(emitted, emitted.dropFirst()) {
      XCTAssertGreaterThanOrEqual(b - a, 0.499)
    }
  }

  /// The zero-write check is only as good as its detector: prove it sees a
  /// file this process writes to its temp and cache folders.
  func testDiskWriteDetectorSeesThisProcessWrites() throws {
    let before = writableFileSnapshot()
    let temp = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("glasses-detector-\(UUID().uuidString).bin")
    let cacheBase = try XCTUnwrap(FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first)
    let cacheDir = cacheBase.appendingPathComponent(Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.processName)
    try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    let cached = cacheDir.appendingPathComponent("glasses-detector-\(UUID().uuidString).bin")
    try Data([1, 2, 3]).write(to: temp)
    try Data([4, 5]).write(to: cached)
    defer {
      try? FileManager.default.removeItem(at: temp)
      try? FileManager.default.removeItem(at: cached)
    }
    let after = writableFileSnapshot()
    let added = Set(after.keys).subtracting(before.keys).map { ($0 as NSString).lastPathComponent }
    XCTAssertTrue(added.contains(temp.lastPathComponent), "temp write not detected: \(added)")
    XCTAssertTrue(added.contains(cached.lastPathComponent), "cache write not detected: \(added)")
  }
}
