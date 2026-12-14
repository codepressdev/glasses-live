import ExpoModulesCore
import UIKit

/// Forwards Meta AI app callbacks (registration, permissions) to the toolkit.
/// Other deep links are left untouched. A no-op in stub builds.
public final class ExpoMetaGlassesAppDelegateSubscriber: BaseExpoAppDelegateSubscriber, ExpoAppDelegateSubscriberProtocol {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Debug toolkit builds only, and only with the -GlassesLiveSelfTest launch argument.
    GlassesRuntime.runSelfTestIfRequested()
    return true
  }

  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    return GlassesRuntime.handleOpenURL(url)
  }
}
