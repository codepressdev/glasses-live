import CoreGraphics
import Foundation

/// Something on screen that shows the glasses' camera preview. Always called on
/// the main thread; `nil` means "show nothing" (the session stopped).
protocol GlassesPreviewRendering: AnyObject {
  func renderPreview(_ image: CGImage?)
}

/// Where the session publishes decoded camera frames for on-screen preview.
protocol GlassesPreviewPublishing: AnyObject {
  /// True while at least one preview view is mounted (frames are worth decoding into images).
  var hasRenderers: Bool { get }
  /// Publishes a frame from any thread.
  func publish(_ image: CGImage)
  /// Removes the last frame from every preview, so no stale camera image stays on screen.
  func clear()
}

/// Thread-safe broadcaster from the camera pipeline to native preview views.
///
/// Frames arrive off the main thread at the stream rate (up to 30 fps). At most
/// one main-queue hop is outstanding at a time: a frame published while the
/// previous one has not been drawn yet replaces it, so a busy main thread drops
/// frames instead of building a backlog. Views are held weakly, so mounting and
/// unmounting a preview never leaks it. Lives in `Core/Shared` so stub and
/// toolkit builds compile the same bridge code.
final class GlassesPreviewSink: GlassesPreviewPublishing {
  static let shared = GlassesPreviewSink()

  private struct WeakRenderer {
    weak var value: GlassesPreviewRendering?
  }

  private let lock = NSLock()
  private let deliverOnMain: (@escaping () -> Void) -> Void
  private var renderers: [ObjectIdentifier: WeakRenderer] = [:]
  private var latest: CGImage?
  private var drainScheduled = false
  private var stats = Stats()

  struct Stats: Equatable {
    /// Frames handed to `publish`.
    var published = 0
    /// Main-queue passes that drew a frame (or cleared) on the mounted views.
    var delivered = 0
    /// Frames replaced by a newer one before the main thread drew them.
    var coalesced = 0
  }

  /// - Parameter deliverOnMain: how work reaches the main thread (tests pass a manual queue).
  init(deliverOnMain: @escaping (@escaping () -> Void) -> Void = { DispatchQueue.main.async(execute: $0) }) {
    self.deliverOnMain = deliverOnMain
  }

  var hasRenderers: Bool {
    return lock.locked {
      pruneLocked()
      return !renderers.isEmpty
    }
  }

  var rendererCount: Int {
    return lock.locked {
      pruneLocked()
      return renderers.count
    }
  }

  var statistics: Stats {
    return lock.locked { stats }
  }

  /// The frame a newly mounted view would show (tests).
  var currentImage: CGImage? {
    return lock.locked { latest }
  }

  /// Starts showing frames on `renderer`. Call on the main thread; it draws the latest frame at once.
  func attach(_ renderer: GlassesPreviewRendering) {
    let image: CGImage? = lock.locked {
      pruneLocked()
      renderers[ObjectIdentifier(renderer)] = WeakRenderer(value: renderer)
      return latest
    }
    renderer.renderPreview(image)
  }

  /// Stops showing frames on `renderer`. Safe to call more than once.
  func detach(_ renderer: GlassesPreviewRendering) {
    lock.locked {
      renderers[ObjectIdentifier(renderer)] = nil
      pruneLocked()
    }
  }

  func publish(_ image: CGImage) {
    let schedule: Bool = lock.locked {
      stats.published += 1
      if drainScheduled && latest != nil { stats.coalesced += 1 }
      latest = image
      return scheduleLocked()
    }
    if schedule { deliverOnMain { [weak self] in self?.drain() } }
  }

  func clear() {
    let schedule: Bool = lock.locked {
      latest = nil
      return scheduleLocked()
    }
    if schedule { deliverOnMain { [weak self] in self?.drain() } }
  }

  // MARK: - Private

  /// Marks a main-queue pass as pending; false when one is already on its way.
  private func scheduleLocked() -> Bool {
    if drainScheduled { return false }
    drainScheduled = true
    return true
  }

  private func drain() {
    let (image, targets): (CGImage?, [GlassesPreviewRendering]) = lock.locked {
      drainScheduled = false
      stats.delivered += 1
      pruneLocked()
      return (latest, renderers.values.compactMap { $0.value })
    }
    for target in targets { target.renderPreview(image) }
  }

  private func pruneLocked() {
    renderers = renderers.filter { $0.value.value != nil }
  }
}
