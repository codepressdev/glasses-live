import AVFoundation
import Foundation

/// Optional on-device text-to-speech through the current audio route (the
/// glasses when HFP is active). No network. Speaking again interrupts the
/// previous utterance.
final class SpeechHelper: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private let lock = NSLock()
  private var pending: [ObjectIdentifier: CheckedContinuation<Void, Never>] = [:]

  override init() {
    super.init()
    synthesizer.delegate = self
    synthesizer.usesApplicationAudioSession = true
  }

  /// Resolves when the utterance finishes or is interrupted.
  func speak(_ text: String, language: String?, rate: Double?) async {
    let utterance = AVSpeechUtterance(string: text)
    if let language = language, let voice = AVSpeechSynthesisVoice(language: language) {
      utterance.voice = voice
    }
    if let rate = rate {
      let clamped = min(max(Float(rate), AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
      utterance.rate = clamped
    }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      pending[ObjectIdentifier(utterance)] = continuation
      lock.unlock()
      synthesizer.speak(utterance)
    }
  }

  func stop() {
    synthesizer.stopSpeaking(at: .immediate)
  }

  private func finish(_ utterance: AVSpeechUtterance) {
    lock.lock()
    let continuation = pending.removeValue(forKey: ObjectIdentifier(utterance))
    lock.unlock()
    continuation?.resume()
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    finish(utterance)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    finish(utterance)
  }
}
