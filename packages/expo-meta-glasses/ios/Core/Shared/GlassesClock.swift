import Foundation

/// Wall-clock milliseconds since 1970, the timestamp unit used in every event.
func glassesNowMs() -> Double {
  return (Date().timeIntervalSince1970 * 1000).rounded()
}
