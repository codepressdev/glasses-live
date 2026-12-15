import Foundation

/// The toolkit's device-session states, without the toolkit, so the start
/// wait can be unit-tested in every build.
enum DeviceSessionPhase: String, Equatable, Sendable {
  case idle
  case starting
  case started
  case paused
  case stopping
  case stopped
}

/// Decides, state by state, whether a just-started device session came up.
///
/// The toolkit's state stream can replay the session's current state first,
/// so a fresh session may report `.stopped` (or `.idle`) before `.starting`.
/// That replay is not a failure. A `.stopped` after `.starting`, or one that
/// follows an error the toolkit reported for this session, is.
struct DeviceSessionStartGate: Equatable {
  enum Outcome: Equatable {
    case waiting
    case started
    case failed
  }

  private(set) var sawStarting = false

  mutating func observe(_ phase: DeviceSessionPhase, errorReported: Bool = false) -> Outcome {
    switch phase {
    case .started:
      return .started
    case .starting:
      sawStarting = true
      return .waiting
    case .stopped:
      return sawStarting || errorReported ? .failed : .waiting
    case .idle, .paused, .stopping:
      return .waiting
    }
  }
}

/// Thread-safe holder for the latest error the toolkit reported while a session starts.
final class LatestErrorBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: String?

  func set(_ message: String) { lock.locked { value = message } }
  var latest: String? { lock.locked { value } }
}

extension DeviceSessionStartGate {
  /// Waits until `states` reports `.started`. Returns at once when `current()`
  /// already is `.started`. Throws `GlassesError.camera` with the session
  /// state and the latest toolkit error when the session stops after starting
  /// or `timeout` passes first.
  static func waitUntilStarted(
    states: AsyncStream<DeviceSessionPhase>,
    current: @escaping @Sendable () -> DeviceSessionPhase,
    latestError: LatestErrorBox,
    timeout: TimeInterval
  ) async throws {
    if current() == .started { return }
    let outcome = await withTaskGroup(of: Outcome.self) { group -> Outcome in
      group.addTask {
        var gate = DeviceSessionStartGate()
        for await phase in states {
          let outcome = gate.observe(phase, errorReported: latestError.latest != nil)
          if outcome != .waiting { return outcome }
        }
        // The stream ended without a verdict: trust the session's own state.
        return current() == .started ? .started : .failed
      }
      group.addTask {
        try? await Task.sleep(nanoseconds: UInt64(max(0, timeout) * 1_000_000_000))
        return .waiting
      }
      let first = await group.next() ?? .waiting
      group.cancelAll()
      return first
    }
    if outcome == .started { return }
    // A late `.started` that raced the timeout still counts.
    if current() == .started { return }
    throw GlassesError.camera(failureMessage(timedOut: outcome == .waiting, timeout: timeout, state: current(), error: latestError.latest))
  }

  static func failureMessage(timedOut: Bool, timeout: TimeInterval, state: DeviceSessionPhase, error: String?) -> String {
    var message = timedOut
      ? "The glasses session did not start within \(Int(timeout.rounded())) s"
      : "The glasses session stopped while starting"
    message += " (session state: \(state.rawValue))"
    if let error = error, !error.isEmpty {
      message += ". Toolkit error: \(error)"
    } else {
      message += ". Are the glasses on, unfolded and registered?"
    }
    return message
  }
}
