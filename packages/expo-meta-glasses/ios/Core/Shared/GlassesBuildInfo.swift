import Foundation

/// What this binary was compiled with. Everything here is decided at compile time.
enum GlassesBuildInfo {
  #if GLASSES_DAT_ENABLED
  static let datEnabled = true
  /// The Meta Wearables Device Access Toolkit release this module targets.
  static let toolkitVersion: String? = "1.1.1"
  #else
  static let datEnabled = false
  static let toolkitVersion: String? = nil
  #endif

  #if GLASSES_DAT_ENABLED && DEBUG && canImport(MWDATMockDevice)
  static let mockDeviceKit = true
  #else
  static let mockDeviceKit = false
  #endif

  #if DEBUG
  static let debug = true
  #else
  static let debug = false
  #endif

  static func payload() -> [String: Any] {
    return [
      "datEnabled": datEnabled,
      "mockDeviceKit": mockDeviceKit,
      "debug": debug,
      "toolkitVersion": toolkitVersion.map { $0 as Any } ?? NSNull(),
    ]
  }
}
