import AVFoundation
import Foundation

enum AudioPortKind: String, Equatable {
  case bluetoothHFP
  case bluetoothA2DP
  case bluetoothLE
  case builtInMic
  case builtInSpeaker
  case builtInReceiver
  case headphones
  case carAudio
  case usb
  case other

  var isBuiltIn: Bool {
    return self == .builtInMic || self == .builtInSpeaker || self == .builtInReceiver
  }

  init(port: AVAudioSession.Port) {
    switch port {
    case .bluetoothHFP: self = .bluetoothHFP
    case .bluetoothA2DP: self = .bluetoothA2DP
    case .bluetoothLE: self = .bluetoothLE
    case .builtInMic: self = .builtInMic
    case .builtInSpeaker: self = .builtInSpeaker
    case .builtInReceiver: self = .builtInReceiver
    case .headphones, .headsetMic: self = .headphones
    case .carAudio: self = .carAudio
    case .usbAudio: self = .usb
    default: self = .other
    }
  }
}

struct AudioPortInfo: Equatable {
  var kind: AudioPortKind
  var name: String

  func payload() -> [String: Any] {
    return ["kind": kind.rawValue, "name": name]
  }
}

/// Where audio is going right now.
struct AudioRouteSnapshot: Equatable {
  var inputs: [AudioPortInfo]
  var outputs: [AudioPortInfo]

  static let empty = AudioRouteSnapshot(inputs: [], outputs: [])

  /// The glasses mic is the active input (Bluetooth hands-free profile).
  var inputOnGlasses: Bool { inputs.contains { $0.kind == .bluetoothHFP } }
  /// The glasses speakers are the active output.
  var outputOnGlasses: Bool { outputs.contains { $0.kind == .bluetoothHFP } }
  /// Both directions are on the glasses, which is what echo cancellation and privacy expect.
  var onGlasses: Bool { inputOnGlasses && outputOnGlasses }
  /// Some side fell back to the phone's own mic, speaker or earpiece.
  var usesPhoneHardware: Bool { (inputs + outputs).contains { $0.kind.isBuiltIn } }

  var summary: String {
    let ins = inputs.map { $0.kind.rawValue }.joined(separator: "+")
    let outs = outputs.map { $0.kind.rawValue }.joined(separator: "+")
    return "in: \(ins.isEmpty ? "none" : ins), out: \(outs.isEmpty ? "none" : outs)"
  }

  func payload() -> [String: Any] {
    return [
      "inputs": inputs.map { $0.payload() },
      "outputs": outputs.map { $0.payload() },
      "onGlasses": onGlasses,
    ]
  }

  init(inputs: [AudioPortInfo], outputs: [AudioPortInfo]) {
    self.inputs = inputs
    self.outputs = outputs
  }

  init(route: AVAudioSessionRouteDescription) {
    inputs = route.inputs.map { AudioPortInfo(kind: AudioPortKind(port: $0.portType), name: $0.portName) }
    outputs = route.outputs.map { AudioPortInfo(kind: AudioPortKind(port: $0.portType), name: $0.portName) }
  }
}
