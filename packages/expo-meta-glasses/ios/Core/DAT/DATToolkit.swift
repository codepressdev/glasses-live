#if GLASSES_DAT_ENABLED
import Foundation
import MWDATCore

/// Thin, clean-room wrapper over the toolkit's app-level calls.
enum DATToolkit {
  private static let lock = NSLock()
  private static var configured = false
  /// Debug Mock Device Kit runs proceed even if `configure()` failed, as Meta's
  /// own Mock Device Kit tests do (`try? Wearables.configure()`).
  private static var tolerateConfigureFailure = false
  private static var configureError: String?
  /// Why the last `configure()` failed, if it did.
  static var lastConfigureError: String? { lock.locked { configureError } }

  /// `Wearables.configure()` exactly once, lazily (nothing runs until the app
  /// first asks for glasses features) and always on the main thread, where
  /// the toolkit expects to be set up at app launch.
  static func configureIfNeeded() throws {
    if lock.locked({ configured }) { return }
    // Hop to main outside the lock so a main-thread caller can never deadlock on it.
    if Thread.isMainThread {
      try configureOnMain()
    } else {
      try DispatchQueue.main.sync { try configureOnMain() }
    }
  }

  /// Runs only on the main thread, so calls are serialized.
  private static func configureOnMain() throws {
    if lock.locked({ configured }) { return }
    do {
      try Wearables.configure()
    } catch {
      if let wearablesError = error as? WearablesError, wearablesError == .alreadyConfigured {
        // Someone else configured it first; that is fine.
      } else {
        let message = describe(error)
        lock.locked { configureError = message }
        if !lock.locked({ tolerateConfigureFailure }) {
          throw GlassesError.toolkit("Could not configure the Meta Wearables toolkit: \(message)")
        }
      }
    }
    lock.locked { configured = true }
  }

  #if DEBUG
  /// Debug only: used by the Mock Device Kit harness.
  static func tolerateConfigureFailureForMockDevice() {
    lock.locked { tolerateConfigureFailure = true }
  }
  #endif

  static func registrationState() throws -> String {
    try configureIfNeeded()
    switch Wearables.shared.registrationState {
    case .unavailable: return "unavailable"
    case .available: return "available"
    case .registering: return "registering"
    case .registered: return "registered"
    @unknown default: return "unavailable"
    }
  }

  static func startRegistration() async throws {
    try configureIfNeeded()
    do {
      try await Wearables.shared.startRegistration()
    } catch {
      throw GlassesError.toolkit(describe(error))
    }
  }

  static func startUnregistration() async throws {
    try configureIfNeeded()
    do {
      try await Wearables.shared.startUnregistration()
    } catch {
      throw GlassesError.toolkit(describe(error))
    }
  }

  /// Hands a deep link back to the toolkit (Meta AI app callbacks). True when it was one.
  static func handleUrl(_ url: URL) async -> Bool {
    guard (try? configureIfNeeded()) != nil else { return false }
    do {
      return try await Wearables.shared.handleUrl(url)
    } catch {
      return false
    }
  }

  static func cameraPermission(request: Bool) async throws -> String {
    try configureIfNeeded()
    do {
      let status: PermissionStatus
      if request {
        status = try await Wearables.shared.requestPermission(.camera)
      } else {
        status = try await Wearables.shared.checkPermissionStatus(.camera)
      }
      return status == .granted ? "granted" : "denied"
    } catch {
      throw GlassesError.toolkit(describe(error))
    }
  }

  static func describe(_ error: Error) -> String {
    if let datError = error as? DatError { return datError.description }
    return error.localizedDescription
  }
}
#endif
