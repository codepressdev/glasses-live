// swift-tools-version:5.9
//
// Swift Package used only to build and unit-test the native core on an iOS
// simulator (`xcodebuild test`). Host apps consume the module through
// ExpoMetaGlasses.podspec instead.
//
// The Meta Wearables Device Access Toolkit is linked only when
// GLASSES_DAT_ENABLED=1 or CODEPRESS_MOBILE_GLASSES=1 is set in the
// environment that resolves this manifest; otherwise the package has no
// dependencies at all and compiles the stub.

import Foundation
import PackageDescription

let environment = ProcessInfo.processInfo.environment
let datEnabled = environment["GLASSES_DAT_ENABLED"] == "1" || environment["CODEPRESS_MOBILE_GLASSES"] == "1"

/// The toolkit release this module is written against.
let toolkitVersion: Version = "1.1.1"

var dependencies: [Package.Dependency] = []
var coreDependencies: [Target.Dependency] = []
var swiftSettings: [SwiftSetting] = []

if datEnabled {
  dependencies.append(.package(url: "https://github.com/meta/meta-wearables-dat-ios", exact: toolkitVersion))
  coreDependencies.append(contentsOf: [
    .product(name: "MWDATCore", package: "meta-wearables-dat-ios"),
    .product(name: "MWDATCamera", package: "meta-wearables-dat-ios"),
    // Tests always build Debug, which is when the module links the Mock Device Kit.
    .product(name: "MWDATMockDevice", package: "meta-wearables-dat-ios"),
  ])
  swiftSettings.append(.define("GLASSES_DAT_ENABLED"))
}

let package = Package(
  name: "MetaGlassesCore",
  platforms: [.iOS("17.2")],
  products: [
    .library(name: "MetaGlassesCore", targets: ["MetaGlassesCore"]),
  ],
  dependencies: dependencies,
  targets: [
    .target(
      name: "MetaGlassesCore",
      dependencies: coreDependencies,
      path: "Core",
      swiftSettings: swiftSettings
    ),
    .testTarget(
      name: "MetaGlassesCoreTests",
      dependencies: ["MetaGlassesCore"],
      path: "Tests/MetaGlassesCoreTests",
      resources: [.copy("Fixtures")],
      swiftSettings: swiftSettings
    ),
  ],
  swiftLanguageVersions: [.v5]
)
