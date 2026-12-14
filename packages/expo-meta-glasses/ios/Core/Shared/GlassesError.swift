import Foundation

/// Errors surfaced to JavaScript. `code` is stable; `message` is for people.
enum GlassesError: Error, Equatable, LocalizedError {
  /// Built without the Meta toolkit (stub), or the feature needs a Debug build.
  case unavailable(String)
  case alreadyRunning
  case notRunning
  case cancelled
  /// Audio is on the phone's own mic/speaker instead of the glasses.
  case audioNotOnGlasses(String)
  case audioSession(String)
  case audioEngine(String)
  case camera(String)
  case toolkit(String)
  case invalidArgument(String)

  var code: String {
    switch self {
    case .unavailable: return "glasses_unavailable"
    case .alreadyRunning: return "already_running"
    case .notRunning: return "not_running"
    case .cancelled: return "cancelled"
    case .audioNotOnGlasses: return "audio_not_on_glasses"
    case .audioSession: return "audio_session_failed"
    case .audioEngine: return "audio_engine_failed"
    case .camera: return "camera_failed"
    case .toolkit: return "toolkit_error"
    case .invalidArgument: return "invalid_argument"
    }
  }

  var message: String {
    switch self {
    case .unavailable(let detail): return detail
    case .alreadyRunning: return "A glasses session is already running."
    case .notRunning: return "No glasses session is running."
    case .cancelled: return "The glasses session was stopped while starting."
    case .audioNotOnGlasses(let route): return "Audio is not routed to the glasses (\(route))."
    case .audioSession(let detail),
         .audioEngine(let detail),
         .camera(let detail),
         .toolkit(let detail),
         .invalidArgument(let detail):
      return detail
    }
  }

  var errorDescription: String? { "\(code): \(message)" }

  static let notCompiled = GlassesError.unavailable(
    "Meta glasses support is not compiled into this build. Rebuild with GLASSES_DAT_ENABLED=1 to enable it."
  )
}
