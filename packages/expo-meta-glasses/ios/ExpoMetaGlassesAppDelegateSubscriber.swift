import ExpoModulesCore
import UIKit

/// Forwards Meta AI app callbacks (registration, permissions) to the toolkit.
/// Other deep links are left untouched. A no-op in stub builds.
public final class ExpoMetaGlassesAppDelegateSubscriber: BaseExpoAppDelegateSubscriber, ExpoAppDelegateSubscriberProtocol {
  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return GlassesRuntime.handleOpenURL(url)
  }
}
