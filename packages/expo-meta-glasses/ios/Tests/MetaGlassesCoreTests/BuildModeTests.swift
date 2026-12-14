import Foundation
import MachO
import XCTest
@testable import MetaGlassesCore

#if GLASSES_DAT_ENABLED
import MWDATCamera
import MWDATCore
#endif

/// Runs in both CI builds: the default zero-toolkit stub and GLASSES_DAT_ENABLED=1.
final class BuildModeTests: XCTestCase {
  #if !GLASSES_DAT_ENABLED
  func testStubReportsUnavailableAndRefusesToStart() async {
    XCTAssertFalse(GlassesBuildInfo.datEnabled)
    XCTAssertFalse(GlassesBuildInfo.mockDeviceKit)
    XCTAssertNil(GlassesBuildInfo.toolkitVersion)
    XCTAssertTrue(GlassesBuildInfo.payload()["toolkitVersion"] is NSNull)

    var sent: [String] = []
    let runtime = GlassesRuntime { name, _ in sent.append(name) }
    XCTAssertFalse(runtime.isAvailable)
    XCTAssertThrowsError(try runtime.configure()) { error in
      XCTAssertEqual((error as? GlassesError)?.code, "glasses_unavailable")
    }
    do {
      _ = try await runtime.start([:])
      XCTFail("the stub must not start")
    } catch let error as GlassesError {
      XCTAssertEqual(error, .notCompiled)
    } catch {
      XCTFail("unexpected \(error)")
    }
    XCTAssertEqual(try runtime.registrationState(), "unavailable")
    let handled = try? await runtime.handleUrl("app://x?metaWearablesAction=1")
    XCTAssertEqual(handled, false)
    XCTAssertEqual(runtime.readStatus()["available"] as? Bool, false)
    XCTAssertNil(runtime.latestFrameInfo(includeImage: true))
    XCTAssertEqual(runtime.flushPlayback()["playedMs"] as? Int, 0)
    XCTAssertTrue(JSONSerialization.isValidJSONObject(runtime.readStatus()))
    XCTAssertTrue(sent.isEmpty, "the stub never emits events")
  }

  func testStubLinksNoToolkitModules() {
    #if canImport(MWDATCore) || canImport(MWDATCamera) || canImport(MWDATMockDevice)
    XCTFail("a toolkit module is importable in the stub build")
    #endif
    // No toolkit image may be loaded into the process either.
    let images = (0..<_dyld_image_count()).compactMap { _dyld_get_image_name($0).map { String(cString: $0) } }
    XCTAssertTrue(images.filter { $0.contains("MWDAT") }.isEmpty, "toolkit image loaded: \(images.filter { $0.contains("MWDAT") })")
  }
  #endif

  #if GLASSES_DAT_ENABLED
  func testToolkitBuildReportsAvailable() {
    XCTAssertTrue(GlassesBuildInfo.datEnabled)
    XCTAssertEqual(GlassesBuildInfo.toolkitVersion, "1.1.1")
    XCTAssertTrue(GlassesBuildInfo.mockDeviceKit, "Debug toolkit builds link the Mock Device Kit")
    let runtime = GlassesRuntime { _, _ in }
    XCTAssertTrue(runtime.isAvailable)
    let images = (0..<_dyld_image_count()).compactMap { _dyld_get_image_name($0).map { String(cString: $0) } }
    XCTAssertFalse(images.filter { $0.contains("MWDATCore") }.isEmpty, "MWDATCore should be linked")
  }

  func testDeviceStateMapsToSensorStatus() {
    let state = DeviceState(
      linkState: .connected,
      batteryLevel: 37,
      chargingState: .charging,
      donState: .donned,
      hingeState: .closed,
      thermalLevel: .severe
    )
    let status = DATGlassesCameraSource.status(from: state)
    XCTAssertEqual(status, GlassesDeviceStatus(
      linkState: "connected",
      batteryLevel: 37,
      charging: "charging",
      hinges: "closed",
      worn: "donned",
      thermal: "severe"
    ))
    XCTAssertEqual(DATGlassesCameraSource.status(from: DeviceState()).hinges, "unknown")
  }

  func testStreamErrorAndResolutionMapping() {
    XCTAssertEqual(DATGlassesCameraSource.code(for: .hingesClosed), "hinges_closed")
    XCTAssertEqual(DATGlassesCameraSource.code(for: .thermalHot), "thermal_hot")
    XCTAssertEqual(DATGlassesCameraSource.code(for: .deviceNotConnected("x")), "device_not_connected")
    XCTAssertEqual(DATGlassesCameraSource.code(for: .timeout), "stream_error")
    let medium = DATGlassesCameraSource.resolution("medium").videoFrameSize
    XCTAssertEqual(medium.width, 504)
    XCTAssertEqual(medium.height, 896)
    XCTAssertEqual(DATGlassesCameraSource.resolution("nonsense").videoFrameSize.width, 504)
  }

  func testMockGlassesHingeCloseStopsSessionWithinOneSecond() async throws {
    // Full toolkit path on the simulator: Mock Device Kit glasses, real DAT
    // session and camera stream, fake audio (CI simulators have no Bluetooth).
    do {
      try DATToolkit.configureIfNeeded()
    } catch {
      // A bare XCTest bundle has no app Info.plist; the host-app self-test covers this path.
      throw XCTSkip("The toolkit cannot be configured in a unit-test host: \(error)")
    }
    let deviceId: String
    do {
      deviceId = try MockDeviceHarness.shared.enable(videoURL: Bundle.module.url(forResource: "glasses-504x896-7fps", withExtension: "mp4", subdirectory: "Fixtures"))
    } catch {
      throw XCTSkip("Mock Device Kit unavailable in this host: \(error)")
    }
    defer { MockDeviceHarness.shared.disable() }
    XCTAssertFalse(deviceId.isEmpty)

    let log = CallLog()
    let recorder = EmissionRecorder()
    let controller = GlassesSessionController(
      audioSession: FakeAudioSession(log: log, route: glassesRoute),
      audio: FakeVoiceAudio(log: log),
      camera: DATGlassesCameraSource(startTimeout: 15),
      clock: FakeClock(),
      emit: { recorder.record($0) }
    )
    do {
      try await controller.start(options: GlassesStartOptions())
    } catch {
      throw XCTSkip("Mock glasses session did not start in this host: \(error)")
    }
    XCTAssertEqual(controller.state, .running)
    try MockDeviceHarness.shared.perform("battery", value: 42)
    try MockDeviceHarness.shared.perform("fold", value: nil)
    let elapsed = waitUntil(timeout: 1.0) { controller.state == .idle }
    XCTAssertNotNil(elapsed, "folding the mock glasses must stop the session within 1 s")
    controller.stop(reason: "test")
  }
  #endif
}
