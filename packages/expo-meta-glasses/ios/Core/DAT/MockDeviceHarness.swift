#if GLASSES_DAT_ENABLED && DEBUG && canImport(MWDATMockDevice)
import Foundation
import MWDATCore
import MWDATMockDevice

/// Debug-only simulated glasses (Meta's Mock Device Kit) so the full start →
/// stream → hinge-close path can run on the iOS Simulator without hardware.
final class MockDeviceHarness {
  static let shared = MockDeviceHarness()

  private let lock = NSLock()
  private var glasses: (any MockGlasses)?

  /// Pairs one simulated pair of glasses, powered on, unfolded and worn.
  /// `videoURL` (a local video file) becomes the camera feed.
  func enable(videoURL: URL?) throws -> String {
    DATToolkit.tolerateConfigureFailureForMockDevice()
    try DATToolkit.configureIfNeeded()
    let kit = MockDeviceKit.shared
    if !kit.isEnabled { kit.enable() }
    let paired: any MockGlasses
    do {
      paired = try kit.pairGlasses(model: .rayBanMeta)
    } catch {
      throw GlassesError.toolkit("Mock Device Kit: \(DATToolkit.describe(error))")
    }
    paired.powerOn()
    paired.unfold()
    paired.don()
    if let videoURL = videoURL {
      paired.services.camera.setCameraFeed(fileURL: videoURL)
    }
    lock.locked { glasses = paired }
    return paired.deviceIdentifier
  }

  func perform(_ action: String, value: Double?) throws {
    guard let glasses = lock.locked({ self.glasses }) else {
      throw GlassesError.invalidArgument("Enable the mock device first.")
    }
    switch action {
    case "powerOn": glasses.powerOn()
    case "powerOff": glasses.powerOff()
    case "don": glasses.don()
    case "doff": glasses.doff()
    case "fold": glasses.fold()
    case "unfold": glasses.unfold()
    case "battery": glasses.setBatteryLevel(value.map { Int($0) })
    case "thermal": glasses.setThermalLevel(Self.thermalLevel(value ?? 0))
    case "tap": glasses.services.captouch.tap()
    default: throw GlassesError.invalidArgument("Unknown mock device action: \(action)")
    }
  }

  func disable() {
    let current: (any MockGlasses)? = lock.locked {
      let g = glasses
      glasses = nil
      return g
    }
    let kit = MockDeviceKit.shared
    if let current = current { kit.unpairDevice(current) }
    if kit.isEnabled { kit.disable() }
  }

  static func thermalLevel(_ value: Double) -> ThermalLevel {
    switch Int(value) {
    case ..<1: return .none
    case 1: return .light
    case 2: return .moderate
    case 3: return .severe
    case 4: return .critical
    default: return .emergency
    }
  }
}
#endif
