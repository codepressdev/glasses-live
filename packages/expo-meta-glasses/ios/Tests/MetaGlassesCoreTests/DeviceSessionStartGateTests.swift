import XCTest
@testable import MetaGlassesCore

/// The wait `DATGlassesCameraSource` runs after `DeviceSession.start()`.
final class DeviceSessionStartGateTests: XCTestCase {
  private final class Current: @unchecked Sendable {
    private let lock = NSLock()
    private var phase: DeviceSessionPhase
    init(_ phase: DeviceSessionPhase) { self.phase = phase }
    var value: DeviceSessionPhase {
      get { lock.locked { phase } }
      set { lock.locked { phase = newValue } }
    }
  }

  private func stream(_ phases: [DeviceSessionPhase], finish: Bool = false) -> AsyncStream<DeviceSessionPhase> {
    return AsyncStream { continuation in
      for phase in phases { continuation.yield(phase) }
      if finish { continuation.finish() }
    }
  }

  // MARK: State machine

  func testInitialStoppedReplayIsIgnoredUntilStarting() {
    var gate = DeviceSessionStartGate()
    XCTAssertEqual(gate.observe(.stopped), .waiting, "a replayed pre-start .stopped is not a failure")
    XCTAssertEqual(gate.observe(.idle), .waiting)
    XCTAssertEqual(gate.observe(.starting), .waiting)
    XCTAssertTrue(gate.sawStarting)
    XCTAssertEqual(gate.observe(.started), .started)
  }

  func testStoppedAfterStartingFails() {
    var gate = DeviceSessionStartGate()
    XCTAssertEqual(gate.observe(.starting), .waiting)
    XCTAssertEqual(gate.observe(.stopping), .waiting)
    XCTAssertEqual(gate.observe(.stopped), .failed)
  }

  func testStoppedAfterAReportedErrorFails() {
    var gate = DeviceSessionStartGate()
    XCTAssertEqual(gate.observe(.stopped, errorReported: true), .failed)
  }

  // MARK: Async wait

  func testAlreadyStartedSessionReturnsImmediately() async throws {
    // The stream never yields: only the session's own state can end the wait.
    let started = Date()
    try await DeviceSessionStartGate.waitUntilStarted(
      states: stream([]),
      current: { .started },
      latestError: LatestErrorBox(),
      timeout: 5
    )
    XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
  }

  func testReplayedStoppedThenStartingThenStartedSucceeds() async throws {
    let current = Current(.stopped)
    let states = AsyncStream<DeviceSessionPhase> { continuation in
      continuation.yield(.stopped)
      Task {
        try? await Task.sleep(nanoseconds: 20_000_000)
        current.value = .starting
        continuation.yield(.starting)
        try? await Task.sleep(nanoseconds: 20_000_000)
        current.value = .started
        continuation.yield(.started)
      }
    }
    try await DeviceSessionStartGate.waitUntilStarted(
      states: states,
      current: { current.value },
      latestError: LatestErrorBox(),
      timeout: 5
    )
  }

  func testStartingThenStoppedFailsWithTheToolkitError() async {
    let errors = LatestErrorBox()
    errors.set("datAppOnTheGlassesUpdateRequired")
    let started = Date()
    do {
      try await DeviceSessionStartGate.waitUntilStarted(
        states: stream([.starting, .stopped]),
        current: { .stopped },
        latestError: errors,
        timeout: 5
      )
      XCTFail("a session that stops while starting must fail")
    } catch let error as GlassesError {
      XCTAssertEqual(error.code, "camera_failed")
      XCTAssertTrue(error.message.contains("stopped while starting"), error.message)
      XCTAssertTrue(error.message.contains("session state: stopped"), error.message)
      XCTAssertTrue(error.message.contains("Toolkit error: datAppOnTheGlassesUpdateRequired"), error.message)
    } catch {
      XCTFail("unexpected \(error)")
    }
    XCTAssertLessThan(Date().timeIntervalSince(started), 1, "a stop after .starting fails right away, without the timeout")
  }

  func testTimeoutReportsStateAndToolkitError() async {
    let errors = LatestErrorBox()
    do {
      // Only the replayed .stopped arrives (ignored); the toolkit reports an
      // error afterwards, but the session never moves again.
      try await DeviceSessionStartGate.waitUntilStarted(
        states: AsyncStream { continuation in
          continuation.yield(.stopped)
          Task {
            try? await Task.sleep(nanoseconds: 50_000_000)
            errors.set("noEligibleDevice")
          }
        },
        current: { .stopped },
        latestError: errors,
        timeout: 0.2
      )
      XCTFail("expected a timeout")
    } catch let error as GlassesError {
      XCTAssertEqual(error.code, "camera_failed")
      XCTAssertTrue(error.message.contains("did not start within"), error.message)
      XCTAssertTrue(error.message.contains("session state: stopped"), error.message)
      XCTAssertTrue(error.message.contains("Toolkit error: noEligibleDevice"), error.message)
    } catch {
      XCTFail("unexpected \(error)")
    }
  }

  func testFailureWithoutToolkitErrorKeepsTheHint() {
    let message = DeviceSessionStartGate.failureMessage(timedOut: true, timeout: 20, state: .idle, error: nil)
    XCTAssertEqual(message, "The glasses session did not start within 20 s (session state: idle). Are the glasses on, unfolded and registered?")
  }
}
