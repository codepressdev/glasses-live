import AVFoundation
import Foundation

/// The parts of `AVAudioSession` the session controller drives. A protocol so
/// tests can record call order without touching real audio hardware.
protocol AudioSessionControlling: AnyObject {
  /// `.playAndRecord` + `.voiceChat` + Bluetooth hands-free.
  func configureForGlassesVoice() throws
  func activate() throws
  /// Selects the glasses' Bluetooth HFP microphone when it is available. Returns whether it was.
  @discardableResult func preferGlassesInput() -> Bool
  func currentRoute() -> AudioRouteSnapshot
  /// Calls `handler` whenever the route changes. Returns an observation token to pass to `stopObservingRoute`.
  func observeRouteChanges(_ handler: @escaping () -> Void) -> AnyObject?
  func stopObservingRoute(_ token: AnyObject?)
  func deactivate()
}

/// The real audio session.
final class SystemAudioSession: AudioSessionControlling {
  private var session: AVAudioSession { AVAudioSession.sharedInstance() }

  /// Hands-free Bluetooth (HFP) is what carries the glasses' microphone.
  static var categoryOptions: AVAudioSession.CategoryOptions {
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      return [.allowBluetoothHFP]
    }
    #endif
    return [.allowBluetooth]
  }

  func configureForGlassesVoice() throws {
    do {
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: Self.categoryOptions)
      // Small IO buffers keep barge-in flushes and echo cancellation tight.
      try? session.setPreferredIOBufferDuration(0.02)
    } catch {
      throw GlassesError.audioSession("Could not configure the audio session: \(error.localizedDescription)")
    }
  }

  func activate() throws {
    do {
      try session.setActive(true)
    } catch {
      throw GlassesError.audioSession("Could not activate the audio session: \(error.localizedDescription)")
    }
  }

  @discardableResult
  func preferGlassesInput() -> Bool {
    guard let hfp = session.availableInputs?.first(where: { $0.portType == .bluetoothHFP }) else { return false }
    if session.preferredInput?.uid != hfp.uid {
      try? session.setPreferredInput(hfp)
    }
    return true
  }

  func currentRoute() -> AudioRouteSnapshot {
    return AudioRouteSnapshot(route: session.currentRoute)
  }

  func observeRouteChanges(_ handler: @escaping () -> Void) -> AnyObject? {
    return NotificationCenter.default.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: nil,
      queue: nil
    ) { _ in handler() }
  }

  func stopObservingRoute(_ token: AnyObject?) {
    if let token = token { NotificationCenter.default.removeObserver(token) }
  }

  func deactivate() {
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }
}
