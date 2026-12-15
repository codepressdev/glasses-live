import AVFoundation
import Foundation

/// The parts of `AVAudioSession` the session controller drives. A protocol so
/// tests can record call order without touching real audio hardware.
protocol AudioSessionControlling: AnyObject {
  /// Makes sure iOS lets this app record: asks when the user has not been
  /// asked yet, and throws `GlassesError.audioSession` when it is off.
  func ensureMicrophonePermission() async throws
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

extension AudioSessionControlling {
  /// Fakes and audio-less sessions need no microphone permission.
  func ensureMicrophonePermission() async throws {}
}

/// The app's iOS record permission.
enum MicrophonePermission: Equatable {
  case undetermined
  case denied
  case granted
}

/// Reads and requests the record permission. A value so tests and audio-less
/// sessions can stand in for iOS.
struct MicrophonePermissionSource {
  var current: () -> MicrophonePermission
  /// Shows the iOS prompt; resolves `true` when the user allows recording.
  var request: () async -> Bool

  /// The real permission (`AVAudioApplication`, iOS 17+).
  static let system = MicrophonePermissionSource(
    current: {
      switch AVAudioApplication.shared.recordPermission {
      case .granted: return .granted
      case .denied: return .denied
      default: return .undetermined
      }
    },
    request: {
      // Without a usage description iOS terminates the app instead of asking.
      guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil else { return false }
      return await AVAudioApplication.requestRecordPermission()
    }
  )

  /// For sessions that never open the microphone (injected audio only, tests).
  static let notRequired = MicrophonePermissionSource(current: { .granted }, request: { true })

  static let deniedMessage = "Microphone permission is off. Enable Microphone for CodePress in iOS Settings."

  /// Returns when recording is allowed; asks once when undetermined; throws otherwise.
  func ensureGranted() async throws {
    switch current() {
    case .granted:
      return
    case .denied:
      throw GlassesError.audioSession(Self.deniedMessage)
    case .undetermined:
      guard await request() else { throw GlassesError.audioSession(Self.deniedMessage) }
    }
  }
}

/// The real audio session.
final class SystemAudioSession: AudioSessionControlling {
  private var session: AVAudioSession { AVAudioSession.sharedInstance() }
  private let microphonePermission: MicrophonePermissionSource

  init(microphonePermission: MicrophonePermissionSource = .system) {
    self.microphonePermission = microphonePermission
  }

  func ensureMicrophonePermission() async throws {
    try await microphonePermission.ensureGranted()
  }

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
