import ExpoModulesCore
import UIKit

/// Native camera preview for the glasses: draws every decoded frame from
/// `GlassesPreviewSink` (up to the stream rate, 24 fps by default) without
/// going through JPEG, base64 or the JS bridge. Plain UIKit, so it compiles in
/// stub builds too, where it simply stays empty.
public final class ExpoMetaGlassesPreviewView: ExpoView, GlassesPreviewRendering {
  private let imageView = UIImageView()
  private let sink: GlassesPreviewSink = .shared
  private var attached = false

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    imageView.contentMode = .scaleAspectFill
    imageView.clipsToBounds = true
    imageView.isAccessibilityElement = false
    imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    imageView.frame = bounds
    addSubview(imageView)
  }

  /// `"cover"` (default) fills the view and crops; `"contain"` letterboxes the whole frame.
  func setContentFit(_ fit: String?) {
    imageView.contentMode = fit == "contain" ? .scaleAspectFit : .scaleAspectFill
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    imageView.frame = bounds
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      guard !attached else { return }
      attached = true
      sink.attach(self)
    } else if attached {
      attached = false
      sink.detach(self)
      imageView.image = nil
    }
  }

  deinit {
    // The sink holds views weakly; this only tidies the table early.
    sink.detach(self)
  }

  /// `GlassesPreviewSink` only calls this on the main thread.
  nonisolated func renderPreview(_ image: CGImage?) {
    MainActor.assumeIsolated {
      imageView.image = image.map { UIImage(cgImage: $0) }
    }
  }
}
