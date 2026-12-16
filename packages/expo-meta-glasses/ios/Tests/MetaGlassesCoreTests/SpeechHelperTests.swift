import AVFoundation
import XCTest
@testable import MetaGlassesCore

/// Voice selection for on-device TTS. Pure: no real voices are needed.
final class SpeechHelperTests: XCTestCase {
  private func voice(
    _ identifier: String,
    _ language: String,
    _ quality: SpeechVoiceOption.Quality,
    novelty: Bool = false,
    personal: Bool = false
  ) -> SpeechVoiceOption {
    SpeechVoiceOption(identifier: identifier, language: language, quality: quality, isNovelty: novelty, isPersonalVoice: personal)
  }

  private func select(_ language: String?, preferred: [String] = [], _ available: [SpeechVoiceOption]) -> String? {
    SpeechHelper.selectBestVoiceIdentifier(language: language, preferredLanguages: preferred, available: available)
  }

  // MARK: Quality ranking

  func testPrefersPremiumOverEnhancedOverDefault() {
    let compact = voice("compact.en-US", "en-US", .default)
    let enhanced = voice("enhanced.en-US", "en-US", .enhanced)
    let premium = voice("premium.en-US", "en-US", .premium)
    XCTAssertEqual(select("en-US", [compact, enhanced, premium]), "premium.en-US")
    XCTAssertEqual(select("en-US", [premium, compact, enhanced]), "premium.en-US")
    XCTAssertEqual(select("en-US", [compact, enhanced]), "enhanced.en-US")
    XCTAssertEqual(select("en-US", [enhanced, compact]), "enhanced.en-US")
  }

  func testOnlyCompactVoicesPicksExactLocaleCompact() {
    let available = [
      voice("compact.en-GB", "en-GB", .default),
      voice("compact.en-US", "en-US", .default),
      voice("compact.fr-FR", "fr-FR", .default),
    ]
    XCTAssertEqual(select("en-US", available), "compact.en-US")
  }

  // MARK: Exact locale vs. regional fallback

  func testPrefersExactLocaleAtEqualQuality() {
    let available = [
      voice("a.premium.en-GB", "en-GB", .premium),
      voice("z.premium.en-US", "en-US", .premium),
      voice("a.enhanced.en-AU", "en-AU", .enhanced),
    ]
    XCTAssertEqual(select("en-US", available), "z.premium.en-US")
  }

  func testExactLocaleEnhancedBeatsOtherRegionPremium() {
    let available = [
      voice("premium.en-GB", "en-GB", .premium),
      voice("enhanced.en-US", "en-US", .enhanced),
    ]
    XCTAssertEqual(select("en-US", available), "enhanced.en-US")
  }

  func testOtherRegionEnhancedBeatsExactLocaleCompact() {
    let available = [
      voice("compact.en-US", "en-US", .default),
      voice("enhanced.en-GB", "en-GB", .enhanced),
    ]
    XCTAssertEqual(select("en-US", available), "enhanced.en-GB")
  }

  func testFullRankingOrder() {
    // exact premium > exact enhanced > other premium > other enhanced > exact default > other default
    var available = [
      voice("6", "en-US", .premium),
      voice("5", "en-US", .enhanced),
      voice("4", "en-GB", .premium),
      voice("3", "en-GB", .enhanced),
      voice("2", "en-US", .default),
      voice("1", "en-GB", .default),
    ]
    for expected in ["6", "5", "4", "3", "2", "1"] {
      XCTAssertEqual(select("en-US", available.shuffled()), expected)
      available.removeAll { $0.identifier == expected }
    }
    XCTAssertNil(select("en-US", available))
  }

  func testTiesBreakDeterministicallyByIdentifier() {
    let available = [
      voice("com.apple.voice.premium.en-US.Zoe", "en-US", .premium),
      voice("com.apple.voice.premium.en-US.Ava", "en-US", .premium),
      voice("com.apple.voice.premium.en-US.Evan", "en-US", .premium),
    ]
    XCTAssertEqual(select("en-US", available), "com.apple.voice.premium.en-US.Ava")
    XCTAssertEqual(select("en-US", available.reversed()), "com.apple.voice.premium.en-US.Ava")
  }

  func testRegionlessLanguageMatchesAnyRegion() {
    let available = [
      voice("compact.de-DE", "de-DE", .default),
      voice("enhanced.de-AT", "de-AT", .enhanced),
    ]
    XCTAssertEqual(select("de", available), "enhanced.de-AT")
  }

  // MARK: Language resolution

  func testNilLanguageUsesFirstPreferredLanguage() {
    let available = [
      voice("premium.en-US", "en-US", .premium),
      voice("enhanced.fr-FR", "fr-FR", .enhanced),
    ]
    XCTAssertEqual(select(nil, preferred: ["fr-FR", "en-US"], available), "enhanced.fr-FR")
  }

  func testEmptyLanguageUsesFirstPreferredLanguage() {
    let available = [
      voice("premium.en-US", "en-US", .premium),
      voice("enhanced.fr-FR", "fr-FR", .enhanced),
    ]
    XCTAssertEqual(select("", preferred: ["fr-FR"], available), "enhanced.fr-FR")
    XCTAssertEqual(select("   ", preferred: ["fr-FR"], available), "enhanced.fr-FR")
  }

  func testNoLanguageAndNoPreferredLanguagesDefaultsToEnglishUS() {
    let available = [
      voice("enhanced.fr-FR", "fr-FR", .enhanced),
      voice("compact.en-US", "en-US", .default),
    ]
    XCTAssertEqual(select(nil, preferred: [], available), "compact.en-US")
  }

  func testExplicitLanguageWinsOverPreferredLanguages() {
    let available = [
      voice("premium.en-US", "en-US", .premium),
      voice("compact.es-ES", "es-ES", .default),
    ]
    XCTAssertEqual(select("es-ES", preferred: ["en-US"], available), "compact.es-ES")
  }

  func testUnderscoreAndCaseAreNormalized() {
    let available = [
      voice("compact.en-GB", "en-GB", .default),
      voice("compact.en-US", "en-US", .default),
    ]
    XCTAssertEqual(select("en_US", available), "compact.en-US")
    XCTAssertEqual(select("EN-us", available), "compact.en-US")
    XCTAssertEqual(select(nil, preferred: ["en_US"], available), "compact.en-US")
    XCTAssertEqual(select("en_US@calendar=gregorian", available), "compact.en-US")
    XCTAssertEqual(select("en-GB", [voice("compact.en_GB", "en_GB", .default)]), "compact.en_GB")
  }

  // MARK: Excluded voices

  func testNoveltyVoicesAreFilteredOut() {
    let available = [
      voice("com.apple.speech.synthesis.voice.Zarvox", "en-US", .premium, novelty: true),
      voice("com.apple.speech.synthesis.voice.Bubbles", "en-US", .enhanced, novelty: true),
      voice("compact.en-US", "en-US", .default),
    ]
    XCTAssertEqual(select("en-US", available), "compact.en-US")
    XCTAssertNil(select("en-US", Array(available.prefix(2))))
  }

  func testPersonalVoiceIsNeverChosen() {
    let available = [
      voice("personal.en-US", "en-US", .premium, personal: true),
      voice("enhanced.en-US", "en-US", .enhanced),
    ]
    XCTAssertEqual(select("en-US", available), "enhanced.en-US")
  }

  // MARK: Negative cases

  func testEmptyCandidateListReturnsNil() {
    XCTAssertNil(select("en-US", []))
    XCTAssertNil(select(nil, preferred: ["en-US"], []))
  }

  func testNoVoiceForRequestedLanguageReturnsNil() {
    let available = [
      voice("premium.fr-FR", "fr-FR", .premium),
      voice("enhanced.de-DE", "de-DE", .enhanced),
    ]
    XCTAssertNil(select("en-US", available))
    XCTAssertNil(select("ja-JP", available))
  }

  func testPrimarySubtagMustMatchExactly() {
    // `en` must not match a language whose code merely starts with "en".
    let available = [voice("x.enx", "enx-US", .premium)]
    XCTAssertNil(select("en-US", available))
  }

  // MARK: Real voices

  func testInstalledVoicesMapAndSelectWithoutCrashing() {
    let options = AVSpeechSynthesisVoice.speechVoices().map { SpeechVoiceOption($0) }
    let picked = SpeechHelper.selectBestVoiceIdentifier(
      language: nil,
      preferredLanguages: Locale.preferredLanguages,
      available: options
    )
    if let picked = picked {
      let option = options.first { $0.identifier == picked }
      XCTAssertNotNil(option)
      XCTAssertEqual(option?.isNovelty, false)
      XCTAssertNotNil(AVSpeechSynthesisVoice(identifier: picked))
    }
  }
}
