import AVFoundation
import Foundation

/// One installed speech voice, reduced to what voice selection needs. A value
/// type so the selection rules can be unit-tested without real voices.
struct SpeechVoiceOption: Equatable {
  enum Quality: Int, Comparable {
    case `default` = 1
    case enhanced = 2
    case premium = 3

    static func < (lhs: Quality, rhs: Quality) -> Bool { lhs.rawValue < rhs.rawValue }
  }

  let identifier: String
  /// BCP-47 tag as the voice reports it, e.g. `en-US`.
  let language: String
  let quality: Quality
  /// Zarvox, Bells, Bubbles and the like. Never chosen for the assistant.
  let isNovelty: Bool
  /// The user's own Personal Voice. Never chosen for the assistant.
  let isPersonalVoice: Bool

  init(identifier: String, language: String, quality: Quality, isNovelty: Bool = false, isPersonalVoice: Bool = false) {
    self.identifier = identifier
    self.language = language
    self.quality = quality
    self.isNovelty = isNovelty
    self.isPersonalVoice = isPersonalVoice
  }

  init(_ voice: AVSpeechSynthesisVoice) {
    let quality: Quality
    switch voice.quality {
    case .premium: quality = .premium
    case .enhanced: quality = .enhanced
    default: quality = .default
    }
    self.init(
      identifier: voice.identifier,
      language: voice.language,
      quality: quality,
      isNovelty: voice.voiceTraits.contains(.isNoveltyVoice),
      isPersonalVoice: voice.voiceTraits.contains(.isPersonalVoice)
    )
  }
}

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
    if let voice = Self.resolveVoice(language: language) {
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

  /// The best installed voice for `language` (or the user's preferred language
  /// when it is nil or empty), falling back to the system's pick for the
  /// language. Nil leaves the utterance on the system default voice.
  private static func resolveVoice(language: String?) -> AVSpeechSynthesisVoice? {
    let options = AVSpeechSynthesisVoice.speechVoices().map { SpeechVoiceOption($0) }
    if let identifier = selectBestVoiceIdentifier(
      language: language,
      preferredLanguages: Locale.preferredLanguages,
      available: options
    ), let voice = AVSpeechSynthesisVoice(identifier: identifier) {
      return voice
    }
    let explicit = language?.trimmingCharacters(in: .whitespacesAndNewlines)
    return AVSpeechSynthesisVoice(language: (explicit?.isEmpty ?? true) ? nil : explicit)
  }

  // MARK: - Voice selection

  /// Picks the most natural installed voice for a language.
  ///
  /// The target is `language` when non-empty, otherwise `preferredLanguages.first`,
  /// otherwise `en-US`. Tags are compared case-insensitively with `_` read as `-`.
  /// Only voices sharing the target's primary language subtag are candidates;
  /// novelty and Personal Voice voices never are. Candidates rank as:
  /// exact-locale premium, exact-locale enhanced, other-region premium,
  /// other-region enhanced, exact-locale default, other-region default, with
  /// ties broken by identifier. Returns nil when nothing matches, so the caller
  /// can fall back to `AVSpeechSynthesisVoice(language:)`.
  static func selectBestVoiceIdentifier(
    language: String?,
    preferredLanguages: [String],
    available: [SpeechVoiceOption]
  ) -> String? {
    let target = normalizedLanguageTag(language)
      ?? preferredLanguages.lazy.compactMap(normalizedLanguageTag).first
      ?? "en-us"
    let targetPrimary = primarySubtag(target)

    var best: (rank: Int, identifier: String)?
    for option in available where !option.isNovelty && !option.isPersonalVoice {
      guard let tag = normalizedLanguageTag(option.language), primarySubtag(tag) == targetPrimary else { continue }
      let rank = selectionRank(quality: option.quality, exactLocale: tag == target)
      if let current = best, rank < current.rank || (rank == current.rank && option.identifier >= current.identifier) {
        continue
      }
      best = (rank, option.identifier)
    }
    return best?.identifier
  }

  /// Higher is better; see `selectBestVoiceIdentifier`.
  private static func selectionRank(quality: SpeechVoiceOption.Quality, exactLocale: Bool) -> Int {
    switch (quality, exactLocale) {
    case (.premium, true): return 6
    case (.enhanced, true): return 5
    case (.premium, false): return 4
    case (.enhanced, false): return 3
    case (.default, true): return 2
    case (.default, false): return 1
    }
  }

  /// `en_US@calendar=gregorian` → `en-us`; nil for nil or blank input.
  static func normalizedLanguageTag(_ tag: String?) -> String? {
    guard let tag = tag else { return nil }
    let base = tag.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
    let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    return trimmed.replacingOccurrences(of: "_", with: "-").lowercased()
  }

  private static func primarySubtag(_ normalizedTag: String) -> Substring {
    normalizedTag.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).first ?? Substring(normalizedTag)
  }

  // MARK: - AVSpeechSynthesizerDelegate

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
