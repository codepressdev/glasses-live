import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

/// Lets through at most one frame per `minInterval` seconds of presentation time.
struct FrameRateGate {
  let minInterval: Double
  private var lastEmitted: Double?

  init(maxFps: Double) {
    minInterval = 1 / max(0.01, maxFps)
  }

  mutating func shouldEmit(at seconds: Double) -> Bool {
    // Small tolerance so 2 fps from a 7 fps source is not starved by jitter.
    if let last = lastEmitted, seconds - last < minInterval - 0.001 { return false }
    lastEmitted = seconds
    return true
  }

  mutating func reset() {
    lastEmitted = nil
  }
}

struct JPEGFrame {
  let data: Data
  let width: Int
  let height: Int
  let capturedAtMs: Double
  let seq: Int
}

/// Turns the glasses' camera stream into a few small JPEGs for the model, and
/// every decoded frame into a `CGImage` for the on-screen preview.
///
/// Every compressed HEVC sample is decoded in memory with VideoToolbox (each
/// frame references earlier ones). Each decoded frame goes to `onDecodedFrame`
/// at the full stream rate, before the rate gate; only frames that pass the
/// gate are scaled and JPEG-encoded, entirely on the CPU into `Data`. Nothing
/// is written to disk and no GPU shader caches are created.
final class HEVCFrameSampler {
  /// Hard limits on model JPEGs, whatever the caller asks for. The preview is not limited.
  static let maxFpsLimit = 2.0
  static let maxDimensionLimit = 768

  struct Config: Equatable {
    var maxFps: Double = 2
    var maxDimension: Int = 768
    var quality: Double = 0.6

    func clamped() -> Config {
      return Config(
        maxFps: min(max(maxFps, 0.1), HEVCFrameSampler.maxFpsLimit),
        maxDimension: min(max(maxDimension, 64), HEVCFrameSampler.maxDimensionLimit),
        quality: min(max(quality, 0.1), 1)
      )
    }
  }

  let config: Config
  private var gate: FrameRateGate
  private var session: VTDecompressionSession?
  private var sessionFormat: CMFormatDescription?
  private var seq = 0
  private(set) var decodedFrames = 0
  private(set) var emittedFrames = 0
  private(set) var decodeErrors = 0
  /// Decoded frames handed to `onDecodedFrame`.
  private(set) var previewFrames = 0

  /// Receives every decoded frame as an image, at the stream's own frame rate
  /// and before the JPEG rate gate, on the thread that calls `process`.
  var onDecodedFrame: ((CGImage) -> Void)?
  /// When set and returning false, decoded frames are not turned into preview
  /// images (no preview is on screen), which saves the per-frame image work.
  var wantsDecodedFrames: (() -> Bool)?

  init(config: Config = Config()) {
    self.config = config.clamped()
    gate = FrameRateGate(maxFps: self.config.maxFps)
  }

  deinit {
    invalidate()
  }

  /// Feeds one camera sample (compressed HEVC, or an already-decoded frame).
  /// Returns a JPEG when this frame passes the rate gate.
  func process(_ sample: CMSampleBuffer, capturedAtMs: Double) -> JPEGFrame? {
    let pixelBuffer: CVPixelBuffer
    if let decoded = CMSampleBufferGetImageBuffer(sample) {
      pixelBuffer = decoded
    } else if let decoded = decode(sample) {
      pixelBuffer = decoded
    } else {
      return nil
    }
    decodedFrames += 1

    var image: CGImage?
    if let onDecodedFrame = onDecodedFrame, wantsDecodedFrames?() ?? true {
      image = makeImage(pixelBuffer)
      if let image = image {
        previewFrames += 1
        onDecodedFrame(image)
      }
    }

    let pts = CMSampleBufferGetPresentationTimeStamp(sample)
    let seconds = pts.isValid && pts.isNumeric ? pts.seconds : capturedAtMs / 1000
    guard gate.shouldEmit(at: seconds) else { return nil }
    guard let source = image ?? makeImage(pixelBuffer), let jpeg = encodeJPEG(source) else { return nil }
    seq += 1
    emittedFrames += 1
    return JPEGFrame(data: jpeg.data, width: jpeg.width, height: jpeg.height, capturedAtMs: capturedAtMs, seq: seq)
  }

  func invalidate() {
    if let session = session {
      VTDecompressionSessionInvalidate(session)
    }
    session = nil
    sessionFormat = nil
  }

  // MARK: - Decode

  private func decode(_ sample: CMSampleBuffer) -> CVPixelBuffer? {
    guard let format = CMSampleBufferGetFormatDescription(sample) else { return nil }
    if session == nil || sessionFormat == nil || !CMFormatDescriptionEqual(format, otherFormatDescription: sessionFormat!) {
      invalidate()
      guard makeSession(format) else { return nil }
    }
    guard let session = session else { return nil }

    var output: CVPixelBuffer?
    var decodeStatus: OSStatus = noErr
    let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) {
      status, _, imageBuffer, _, _ in
      decodeStatus = status
      if status == noErr { output = imageBuffer }
    }
    // Synchronous decode: the handler has run, but make sure.
    VTDecompressionSessionWaitForAsynchronousFrames(session)
    if status != noErr || decodeStatus != noErr {
      decodeErrors += 1
      if status == kVTInvalidSessionErr { invalidate() }
      return nil
    }
    return output
  }

  private func makeSession(_ format: CMFormatDescription) -> Bool {
    let attributes: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
      kCVPixelBufferIOSurfacePropertiesKey: [String: Any](),
    ]
    var made: VTDecompressionSession?
    let status = VTDecompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      formatDescription: format,
      decoderSpecification: nil,
      imageBufferAttributes: attributes as CFDictionary,
      outputCallback: nil,
      decompressionSessionOut: &made
    )
    guard status == noErr, let created = made else {
      decodeErrors += 1
      return false
    }
    VTSessionSetProperty(created, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    session = created
    sessionFormat = format
    return true
  }

  // MARK: - Encode

  private func makeImage(_ pixelBuffer: CVPixelBuffer) -> CGImage? {
    var image: CGImage?
    guard VTCreateCGImageFromCVPixelBuffer(pixelBuffer, options: nil, imageOut: &image) == noErr else { return nil }
    return image
  }

  private func encodeJPEG(_ source: CGImage) -> (data: Data, width: Int, height: Int)? {
    let srcW = source.width
    let srcH = source.height
    guard srcW > 0, srcH > 0 else { return nil }
    let scale = min(1, Double(config.maxDimension) / Double(max(srcW, srcH)))
    let width = max(1, Int((Double(srcW) * scale).rounded()))
    let height = max(1, Int((Double(srcH) * scale).rounded()))

    let scaled: CGImage
    if width == srcW && height == srcH {
      scaled = source
    } else {
      guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
      ) else { return nil }
      context.interpolationQuality = .high
      context.draw(source, in: CGRect(x: 0, y: 0, width: width, height: height))
      guard let drawn = context.makeImage() else { return nil }
      scaled = drawn
    }

    let out = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(out as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
      return nil
    }
    let properties: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: config.quality]
    CGImageDestinationAddImage(destination, scaled, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return (out as Data, width, height)
  }
}
