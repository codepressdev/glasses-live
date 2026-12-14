/// Lifecycle of one capture session, as reported to JavaScript.
enum GlassesSessionState: String {
  case idle
  case starting
  case running
  case stopping
}
