import ExpoModulesCore

/// A JavaScript-facing error carrying a stable code and readable message.
final class GlassesException: Exception {
  private let text: String

  init(_ error: Error) {
    if let glassesError = error as? GlassesError {
      text = glassesError.errorDescription ?? glassesError.message
    } else {
      text = error.localizedDescription
    }
    super.init()
  }

  override var reason: String { text }
}

/// The Expo bridge. Identical in stub and toolkit builds; `GlassesRuntime`
/// is the stub unless the pod was installed with GLASSES_DAT_ENABLED=1.
public final class ExpoMetaGlassesModule: Module {
  private lazy var runtime = GlassesRuntime { [weak self] name, body in
    self?.sendEvent(name, body)
  }

  public func definition() -> ModuleDefinition {
    Name("ExpoMetaGlasses")

    Events("onAudioChunk", "onVideoFrame", "onSensorUpdate", "onDeviceEvent")

    Function("isAvailable") { () -> Bool in
      GlassesBuildInfo.datEnabled
    }

    Function("getBuildInfo") { () -> [String: Any] in
      GlassesBuildInfo.payload()
    }

    AsyncFunction("configure") { (promise: Promise) in
      self.run(promise) { try self.runtime.configure() }
    }

    AsyncFunction("getRegistrationState") { (promise: Promise) in
      self.run(promise) { try self.runtime.registrationState() }
    }

    AsyncFunction("startRegistration") { (promise: Promise) in
      self.runAsync(promise) { try await self.runtime.startRegistration() }
    }

    AsyncFunction("startUnregistration") { (promise: Promise) in
      self.runAsync(promise) { try await self.runtime.startUnregistration() }
    }

    AsyncFunction("handleUrl") { (url: String, promise: Promise) in
      self.runAsync(promise) { try await self.runtime.handleUrl(url) }
    }

    AsyncFunction("getCameraPermission") { (promise: Promise) in
      self.runAsync(promise) { try await self.runtime.cameraPermission(request: false) }
    }

    AsyncFunction("requestCameraPermission") { (promise: Promise) in
      self.runAsync(promise) { try await self.runtime.cameraPermission(request: true) }
    }

    AsyncFunction("start") { (options: [String: Any], promise: Promise) in
      self.runAsync(promise) { try await self.runtime.start(options) }
    }

    AsyncFunction("stop") { (reason: String, promise: Promise) in
      self.run(promise) { self.runtime.stop(reason: reason) }
    }

    Function("pushAudio") { (base64: String, sampleRate: Double) in
      do {
        try self.runtime.pushAudio(base64: base64, sampleRate: sampleRate)
      } catch {
        throw GlassesException(error)
      }
    }

    // Synchronous so a barge-in flush is not queued behind other bridge calls.
    Function("flushPlayback") { () -> [String: Any] in
      self.runtime.flushPlayback()
    }

    Function("getPlaybackState") { () -> [String: Any] in
      self.runtime.playbackState()
    }

    Function("getAudioRoute") { () -> [String: Any]? in
      self.runtime.audioRoute()
    }

    AsyncFunction("readGlassesStatus") { (promise: Promise) in
      self.run(promise) { self.runtime.readStatus() }
    }

    AsyncFunction("captureLatestFrameInfo") { (includeImage: Bool, promise: Promise) in
      self.run(promise) { self.runtime.latestFrameInfo(includeImage: includeImage) }
    }

    AsyncFunction("speak") { (text: String, language: String?, rate: Double?, promise: Promise) in
      self.runAsync(promise) { try await self.runtime.speak(text: text, language: language, rate: rate) }
    }

    Function("stopSpeaking") {
      self.runtime.stopSpeaking()
    }

    AsyncFunction("debugEnableMockDevice") { (videoUri: String?, promise: Promise) in
      self.run(promise) { try self.runtime.enableMockDevice(videoUri: videoUri) }
    }

    AsyncFunction("debugMockDeviceAction") { (action: String, value: Double?, promise: Promise) in
      self.run(promise) { try self.runtime.mockDeviceAction(action, value: value) }
    }

    AsyncFunction("debugDisableMockDevice") { (promise: Promise) in
      self.runAsync(promise) { try await self.runtime.disableMockDevice() }
    }

    AsyncFunction("debugInjectWavAudio") { (uri: String, realtime: Bool, promise: Promise) in
      self.runAsync(promise) { try await self.runtime.injectWav(uri: uri, realtime: realtime) }
    }

    // <MetaGlassesPreviewView />: the live camera at the stream rate, drawn natively.
    View(ExpoMetaGlassesPreviewView.self) {
      Prop("contentFit") { (view: ExpoMetaGlassesPreviewView, fit: String?) in
        view.setContentFit(fit)
      }
    }

    OnDestroy {
      self.runtime.stop(reason: "module_destroyed")
      GlassesPreviewSink.shared.clear()
    }
  }

  private func run<T>(_ promise: Promise, _ body: () throws -> T) {
    do {
      Self.resolve(promise, try body())
    } catch {
      promise.reject(GlassesException(error))
    }
  }

  private func runAsync<T>(_ promise: Promise, _ body: @escaping () async throws -> T) {
    Task {
      do {
        Self.resolve(promise, try await body())
      } catch {
        promise.reject(GlassesException(error))
      }
    }
  }

  private static func resolve<T>(_ promise: Promise, _ value: T) {
    if T.self == Void.self {
      promise.resolve(nil)
    } else {
      promise.resolve(unwrap(value))
    }
  }

  /// Turns a nil `Optional` hidden in a generic value into a real nil (JS `null`).
  private static func unwrap(_ value: Any) -> Any? {
    let mirror = Mirror(reflecting: value)
    guard mirror.displayStyle == .optional else { return value }
    guard let wrapped = mirror.children.first?.value else { return nil }
    return unwrap(wrapped)
  }
}
