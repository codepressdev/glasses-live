import AVFoundation
import Foundation

/// Bidirectional voice audio. A protocol so the session controller can be
/// tested without a microphone.
protocol VoiceAudioControlling: AnyObject {
  /// Starts echo-cancelled capture and the reply player. `onChunk` receives
  /// 16 kHz mono PCM16 chunks of `micChunkMs` each.
  func start(micChunkMs: Int, onChunk: @escaping (Data) -> Void) throws
  func stop()
  var isRunning: Bool { get }
  func enqueuePlayback(pcm16: Data, sampleRate: Double) throws
  func flushPlayback() -> PlaybackFlushResult
  func playbackState() -> PlaybackState
  /// Feeds 16 kHz mono PCM16 into the same chunk path the microphone uses (Debug WAV injection).
  func injectMicPCM16(_ data: Data)
}

/// `AVAudioEngine` with Apple's voice processing (echo cancellation, noise
/// suppression, AGC) on the glasses' HFP mic and speakers. Nothing is created
/// until `start()`: constructing this object touches no audio hardware.
final class VoiceAudioEngine: VoiceAudioControlling {
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var playback: PCMPlaybackQueue?
  private var converter: PCMConverter?
  private var chunker: PCMChunker?
  private var onChunk: ((Data) -> Void)?
  private var configObserver: NSObjectProtocol?
  private(set) var micActive = false

  /// Optional: called when the engine restarts or fails after an audio configuration change.
  var onConfigurationChange: ((Error?) -> Void)?

  var isRunning: Bool {
    lock.lock()
    defer { lock.unlock() }
    return engine != nil
  }

  func start(micChunkMs: Int, onChunk: @escaping (Data) -> Void) throws {
    lock.lock()
    defer { lock.unlock() }
    guard engine == nil else { return }

    let engine = AVAudioEngine()
    let chunker = PCMChunker(sampleRate: PCM.micSampleRate, chunkMs: max(10, micChunkMs))
    let converter = PCMConverter(outputFormat: PCM.int16Format(sampleRate: PCM.micSampleRate))
    self.chunker = chunker
    self.converter = converter
    self.onChunk = onChunk

    var micError: Error?
    do {
      try installMicrophone(on: engine, converter: converter)
    } catch {
      micError = error
    }
    #if !targetEnvironment(simulator)
    if let micError = micError { throw micError }
    #endif
    // On the simulator a missing input device is not fatal: injected WAV
    // audio still flows through the same chunk path.
    micActive = micError == nil

    let playback = PCMPlaybackQueue(engine: engine)
    engine.prepare()
    do {
      try engine.start()
    } catch {
      if micActive { engine.inputNode.removeTap(onBus: 0) }
      throw GlassesError.audioEngine("Could not start the audio engine: \(error.localizedDescription)")
    }
    self.engine = engine
    self.playback = playback

    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { [weak self] _ in
      self?.handleConfigurationChange()
    }
  }

  private func installMicrophone(on engine: AVAudioEngine, converter: PCMConverter) throws {
    let input = engine.inputNode
    do {
      // Echo cancellation against our own reply audio, on both the mic and the output.
      try input.setVoiceProcessingEnabled(true)
    } catch {
      throw GlassesError.audioEngine("Voice processing unavailable: \(error.localizedDescription)")
    }
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw GlassesError.audioEngine("No microphone input is available.")
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      self?.handleMicBuffer(buffer)
    }
  }

  private func handleMicBuffer(_ buffer: AVAudioPCMBuffer) {
    lock.lock()
    let converter = self.converter
    lock.unlock()
    guard let converter = converter, let converted = try? converter.convert(buffer) else { return }
    deliver(PCM.data(fromInt16: converted))
  }

  private func deliver(_ pcm16: Data) {
    lock.lock()
    let chunks = chunker?.append(pcm16) ?? []
    let onChunk = self.onChunk
    lock.unlock()
    for chunk in chunks { onChunk?(chunk) }
  }

  func injectMicPCM16(_ data: Data) {
    deliver(data)
  }

  private func handleConfigurationChange() {
    // A route change (glasses connect/disconnect) stops the engine; restart
    // it so capture and playback continue on the new route.
    lock.lock()
    let engine = self.engine
    lock.unlock()
    guard let engine = engine, !engine.isRunning else { return }
    do {
      engine.prepare()
      try engine.start()
      onConfigurationChange?(nil)
    } catch {
      onConfigurationChange?(error)
    }
  }

  func stop() {
    lock.lock()
    let engine = self.engine
    let playback = self.playback
    let observer = configObserver
    self.engine = nil
    self.playback = nil
    self.converter = nil
    self.chunker = nil
    self.onChunk = nil
    self.configObserver = nil
    let hadMic = micActive
    micActive = false
    lock.unlock()

    if let observer = observer { NotificationCenter.default.removeObserver(observer) }
    playback?.stop()
    if let engine = engine {
      if hadMic { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
    }
  }

  func enqueuePlayback(pcm16: Data, sampleRate: Double) throws {
    lock.lock()
    let playback = self.playback
    lock.unlock()
    guard let playback = playback else { throw GlassesError.notRunning }
    try playback.enqueue(pcm16: pcm16, sampleRate: sampleRate)
  }

  func flushPlayback() -> PlaybackFlushResult {
    lock.lock()
    let playback = self.playback
    lock.unlock()
    return playback?.flush() ?? PlaybackFlushResult(playedMs: 0, droppedMs: 0, flushLatencyMs: 0)
  }

  func playbackState() -> PlaybackState {
    lock.lock()
    let playback = self.playback
    lock.unlock()
    return playback?.state() ?? PlaybackState(playedMs: 0, queuedMs: 0, playing: false)
  }
}
