import CoreMedia
import Foundation
@testable import MetaGlassesCore

/// Shared, thread-safe call log so tests can assert cross-object ordering.
final class CallLog {
  private let lock = NSLock()
  private var entries: [String] = []

  func record(_ entry: String) {
    lock.lock()
    entries.append(entry)
    lock.unlock()
  }

  var all: [String] {
    lock.lock()
    defer { lock.unlock() }
    return entries
  }

  func index(of entry: String) -> Int? { all.firstIndex(of: entry) }
  func lastIndex(of entry: String) -> Int? { all.lastIndex(of: entry) }
}

final class FakeClock: GlassesClock {
  private let lock = NSLock()
  private var current: TimeInterval = 1000

  func now() -> TimeInterval {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  /// Real time each fake sleep also takes, to open race windows in tests.
  var realDelayNanoseconds: UInt64 = 0

  func sleep(seconds: TimeInterval) async {
    lock.lock()
    current += max(seconds, 0.001)
    lock.unlock()
    if realDelayNanoseconds > 0 {
      try? await Task.sleep(nanoseconds: realDelayNanoseconds)
    } else {
      await Task.yield()
    }
  }
}

let glassesRoute = AudioRouteSnapshot(
  inputs: [AudioPortInfo(kind: .bluetoothHFP, name: "Glasses")],
  outputs: [AudioPortInfo(kind: .bluetoothHFP, name: "Glasses")]
)

let phoneRoute = AudioRouteSnapshot(
  inputs: [AudioPortInfo(kind: .builtInMic, name: "iPhone Microphone")],
  outputs: [AudioPortInfo(kind: .builtInSpeaker, name: "Speaker")]
)

final class FakeAudioSession: AudioSessionControlling {
  let log: CallLog
  var route: AudioRouteSnapshot
  /// When set, the route switches to the glasses after this many route reads.
  var routeBecomesGlassesAfterReads: Int?
  private var reads = 0
  private(set) var routeHandler: (() -> Void)?
  var isActive = false

  init(log: CallLog, route: AudioRouteSnapshot) {
    self.log = log
    self.route = route
  }

  /// When set, `ensureMicrophonePermission()` throws it (permission off).
  var microphonePermissionError: Error?

  func ensureMicrophonePermission() async throws {
    log.record("session.micPermission")
    if let error = microphonePermissionError { throw error }
  }

  func configureForGlassesVoice() throws { log.record("session.configure") }

  func activate() throws {
    isActive = true
    log.record("session.activate")
  }

  func preferGlassesInput() -> Bool {
    log.record("session.preferGlassesInput")
    return route.inputOnGlasses
  }

  func currentRoute() -> AudioRouteSnapshot {
    reads += 1
    if let after = routeBecomesGlassesAfterReads, reads > after { route = glassesRoute }
    log.record("session.route")
    return route
  }

  func observeRouteChanges(_ handler: @escaping () -> Void) -> AnyObject? {
    routeHandler = handler
    log.record("session.observeRoute")
    return NSObject()
  }

  func stopObservingRoute(_ token: AnyObject?) {
    routeHandler = nil
  }

  func deactivate() {
    isActive = false
    log.record("session.deactivate")
  }
}

final class FakeVoiceAudio: VoiceAudioControlling {
  let log: CallLog
  private(set) var isRunning = false
  private(set) var onChunk: ((Data) -> Void)?
  private(set) var enqueued: [(Data, Double)] = []
  private(set) var injected: [Data] = []

  init(log: CallLog) { self.log = log }

  func start(micChunkMs: Int, onChunk: @escaping (Data) -> Void) throws {
    isRunning = true
    self.onChunk = onChunk
    log.record("audio.start")
  }

  func stop() {
    isRunning = false
    onChunk = nil
    log.record("audio.stop")
  }

  func enqueuePlayback(pcm16: Data, sampleRate: Double) throws { enqueued.append((pcm16, sampleRate)) }
  func flushPlayback() -> PlaybackFlushResult { PlaybackFlushResult(playedMs: 120, droppedMs: 380, flushLatencyMs: 1) }
  func playbackState() -> PlaybackState { PlaybackState(playedMs: 0, queuedMs: 0, playing: false) }

  func injectMicPCM16(_ data: Data) {
    injected.append(data)
    onChunk?(data)
  }

  /// Pretends the microphone produced a chunk.
  func emitMic(_ data: Data) { onChunk?(data) }
}

final class FakeCamera: GlassesCameraSource {
  let log: CallLog
  let clock: GlassesClock
  private(set) var handlers: GlassesCameraHandlers?
  private(set) var startedAt: TimeInterval?
  private(set) var isStreaming = false
  var startError: Error?

  init(log: CallLog, clock: GlassesClock) {
    self.log = log
    self.clock = clock
  }

  func start(config: CameraStartConfig, handlers: GlassesCameraHandlers) async throws {
    log.record("camera.start")
    startedAt = clock.now()
    if let error = startError { throw error }
    self.handlers = handlers
    isStreaming = true
  }

  func stop() {
    isStreaming = false
    log.record("camera.stop")
  }
}

/// Collects controller emissions.
final class EmissionRecorder {
  private let lock = NSLock()
  private var items: [GlassesEmission] = []

  func record(_ emission: GlassesEmission) {
    lock.lock()
    items.append(emission)
    lock.unlock()
  }

  var all: [GlassesEmission] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }

  var events: [[String: Any]] {
    return all.compactMap { if case let .event(e) = $0 { return e } else { return nil } }
  }

  func events(ofType type: String) -> [[String: Any]] {
    return events.filter { $0["type"] as? String == type }
  }

  var states: [String] {
    return events(ofType: "state").compactMap { $0["state"] as? String }
  }

  var sensors: [(key: String, data: [String: Any])] {
    return all.compactMap { if case let .sensor(key, _, data) = $0 { return (key, data) } else { return nil } }
  }

  var audioChunks: [Data] {
    return all.compactMap { if case let .audioChunk(data, _, _, _) = $0 { return data } else { return nil } }
  }

  var videoFrames: [JPEGFrame] {
    return all.compactMap { if case let .videoFrame(frame) = $0 { return frame } else { return nil } }
  }
}

/// Waits (real time) until `condition` holds or `timeout` passes. Returns elapsed seconds, or nil on timeout.
func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> TimeInterval? {
  let start = Date()
  while Date().timeIntervalSince(start) < timeout {
    if condition() { return Date().timeIntervalSince(start) }
    RunLoop.current.run(until: Date().addingTimeInterval(0.005))
  }
  return condition() ? Date().timeIntervalSince(start) : nil
}

/// Every file this process could have written, with sizes, for zero-disk-write
/// checks: its temp directory, Documents, and its own (bundle-ID) folders in
/// Caches, Application Support and Preferences, where system frameworks
/// (ImageIO, VideoToolbox, URL caches) would put files on its behalf.
///
/// On the simulator a bare XCTest host has no sandbox: the rest of the
/// device's Library belongs to system services (Mail, Siri asset downloads,
/// Spotlight, ...) that write at any moment, so it is not watched.
func writableFileSnapshot() -> [String: Int] {
  var roots = [NSTemporaryDirectory()]
  roots += NSSearchPathForDirectoriesInDomains(.documentDirectory, .userDomainMask, true)
  let ownNames = Set([Bundle.main.bundleIdentifier, ProcessInfo.processInfo.processName].compactMap { $0 })
  var ownPrefixes: [String] = []
  for directory in [FileManager.SearchPathDirectory.cachesDirectory, .applicationSupportDirectory] {
    for base in NSSearchPathForDirectoriesInDomains(directory, .userDomainMask, true) {
      roots += ownNames.map { (base as NSString).appendingPathComponent($0) }
    }
  }
  for library in NSSearchPathForDirectoriesInDomains(.libraryDirectory, .userDomainMask, true) {
    ownPrefixes += ownNames.map { ((library as NSString).appendingPathComponent("Preferences") as NSString).appendingPathComponent($0) }
    roots.append((library as NSString).appendingPathComponent("Preferences"))
  }
  var files: [String: Int] = [:]
  for root in Set(roots) {
    guard let enumerator = FileManager.default.enumerator(atPath: root) else { continue }
    let isPreferences = root.hasSuffix("/Preferences")
    while let relative = enumerator.nextObject() as? String {
      // iOS system daemons (PosterKit, assetsd) churn files in the simulator's
      // shared tmp/PFTemporaryDirectory after boot; nothing there is ours.
      if relative == "PFTemporaryDirectory" || relative.hasPrefix("PFTemporaryDirectory/") {
        enumerator.skipDescendants()
        continue
      }
      let path = (root as NSString).appendingPathComponent(relative)
      if isPreferences && !ownPrefixes.contains(where: { path.hasPrefix($0) }) { continue }
      let attributes = try? FileManager.default.attributesOfItem(atPath: path)
      if attributes?[.type] as? FileAttributeType == .typeRegular {
        files[path] = (attributes?[.size] as? NSNumber)?.intValue ?? 0
      }
    }
  }
  return files
}
