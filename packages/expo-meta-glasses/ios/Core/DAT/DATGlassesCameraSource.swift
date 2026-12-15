#if GLASSES_DAT_ENABLED
import CoreMedia
import Foundation
import MWDATCamera
import MWDATCore

/// Camera stream and device telemetry from the glasses through the toolkit.
/// Asks for compressed HEVC (`.hvc1`) so the phone decodes only what it needs.
final class DATGlassesCameraSource: GlassesCameraSource {
  private let lock = NSLock()
  private var session: DeviceSession?
  private var selector: AutoDeviceSelector?
  private var camera: Camera?
  private var tokens = ListenerTokenBag()
  private let startTimeout: TimeInterval
  private let deviceWaitTimeout: TimeInterval

  init(startTimeout: TimeInterval = 20, deviceWaitTimeout: TimeInterval = 5) {
    self.startTimeout = startTimeout
    self.deviceWaitTimeout = deviceWaitTimeout
  }

  /// Toolkit objects (`Wearables`, `DeviceSession`, `Stream`) are set up on
  /// the main actor, as Meta's own camera sample does. Waiting, frame
  /// delivery and every handler stay off the main thread.
  func start(config: CameraStartConfig, handlers: GlassesCameraHandlers) async throws {
    try DATToolkit.configureIfNeeded()
    let wearables = Wearables.shared
    let tokens = ListenerTokenBag()
    lock.locked { self.tokens = tokens }

    // Glasses show up a moment after their link comes up (powered on and
    // unfolded). One selector watches for them; wait until it has an active
    // device, then create the session from that same selector.
    let selector = await MainActor.run { AutoDeviceSelector(wearables: wearables) }
    lock.locked { self.selector = selector }
    let deadline = Date().addingTimeInterval(deviceWaitTimeout)
    while selector.activeDevice == nil && Date() < deadline && !Task.isCancelled {
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
    let session: DeviceSession
    while true {
      do {
        session = try await MainActor.run { try wearables.createSession(deviceSelector: selector) }
        break
      } catch {
        if Date() >= deadline || Task.isCancelled {
          let known = wearables.devices.count
          throw GlassesError.camera(
            "Could not create a glasses session: \(DATToolkit.describe(error)) "
              + "(devices known: \(known), active: \(selector.activeDevice == nil ? "none" : "yes"), "
              + "registration: \(String(describing: wearables.registrationState)))"
          )
        }
        try? await Task.sleep(nanoseconds: 200_000_000)
      }
    }
    lock.locked { self.session = session }

    // Subscribe before start() so no transition or error is missed.
    let states = Self.phases(session.stateStream())
    let latestError = LatestErrorBox()
    session.errorPublisher.listen { error in
      latestError.set(error.description)
      handlers.onError("device_session_error", error.description)
    }.store(in: tokens)

    do {
      try await MainActor.run { try session.start() }
    } catch {
      throw GlassesError.camera("Could not start the glasses session: \(DATToolkit.describe(error))")
    }
    try await DeviceSessionStartGate.waitUntilStarted(
      states: states,
      current: { Self.phase(session.state) },
      latestError: latestError,
      timeout: startTimeout
    )

    if let device = session.device ?? wearables.deviceForIdentifier(session.deviceId) {
      handlers.onDeviceStatus(Self.status(from: device))
      device.addDeviceStateListener { state in
        handlers.onDeviceStatus(Self.status(from: state))
      }.store(in: tokens)
    }

    let streamConfig = StreamConfiguration(
      videoCodec: .hvc1,
      resolution: Self.resolution(config.resolution),
      frameRate: config.frameRate
    )
    let added: Camera?
    do {
      added = try await MainActor.run { try session.addCamera(config: streamConfig) }
    } catch {
      throw GlassesError.camera("Could not attach the glasses camera: \(DATToolkit.describe(error))")
    }
    guard let camera = added else {
      throw GlassesError.camera("The glasses session is not ready for the camera.")
    }
    lock.locked { self.camera = camera }

    let stream = camera.stream
    stream.statePublisher.listen { state in
      handlers.onStreamState(String(describing: state))
    }.store(in: tokens)
    stream.videoFramePublisher.listen { frame in
      handlers.onFrame(frame.sampleBuffer)
    }.store(in: tokens)
    stream.errorPublisher.listen { error in
      if error == .hingesClosed {
        handlers.onHingesClosed()
      } else {
        handlers.onError(Self.code(for: error), error.description)
      }
    }.store(in: tokens)
    await MainActor.run { stream.start() }
  }

  func stop() {
    let (camera, session, tokens): (Camera?, DeviceSession?, ListenerTokenBag) = lock.locked {
      let current = (self.camera, self.session, self.tokens)
      self.camera = nil
      self.session = nil
      self.selector = nil
      self.tokens = ListenerTokenBag()
      return current
    }
    tokens.clear()
    camera?.stop()
    session?.stop()
  }

  // MARK: - Mapping (pure; unit-tested)

  static func resolution(_ name: String) -> StreamingResolution {
    switch name {
    case "low": return .low
    case "high": return .high
    default: return .medium
    }
  }

  static func status(from state: DeviceState) -> GlassesDeviceStatus {
    return GlassesDeviceStatus(
      linkState: String(describing: state.linkState),
      batteryLevel: state.batteryLevel,
      charging: String(describing: state.chargingState),
      hinges: String(describing: state.hingeState),
      worn: String(describing: state.donState),
      thermal: String(describing: state.thermalLevel)
    )
  }

  static func status(from device: Device) -> GlassesDeviceStatus {
    return GlassesDeviceStatus(
      linkState: String(describing: device.linkState),
      batteryLevel: device.batteryLevel,
      charging: String(describing: device.chargingState),
      hinges: String(describing: device.hingeState),
      worn: String(describing: device.donState),
      thermal: String(describing: device.thermalLevel)
    )
  }

  static func code(for error: StreamError) -> String {
    switch error {
    case .hingesClosed: return "hinges_closed"
    case .thermalHot: return "thermal_hot"
    case .batteryLow: return "battery_low"
    case .permissionDenied: return "camera_permission_denied"
    case .deviceNotConnected, .deviceNotFound: return "device_not_connected"
    default: return "stream_error"
    }
  }

  static func phase(_ state: DeviceSessionState) -> DeviceSessionPhase {
    switch state {
    case .idle: return .idle
    case .starting: return .starting
    case .started: return .started
    case .paused: return .paused
    case .stopping: return .stopping
    case .stopped: return .stopped
    }
  }

  private static func phases(_ states: AsyncStream<DeviceSessionState>) -> AsyncStream<DeviceSessionPhase> {
    return AsyncStream { continuation in
      let task = Task {
        for await state in states { continuation.yield(phase(state)) }
        continuation.finish()
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }
}
#endif
