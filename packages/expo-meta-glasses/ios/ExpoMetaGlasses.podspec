require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

# Compile-time toolkit gate. Unless one of these is exactly '1' when
# `pod install` runs, the pod links no external framework, adds no build
# setting, and compiles only the stub (isAvailable() == false).
glasses_dat_enabled = ENV['CODEPRESS_MOBILE_GLASSES'] == '1' || ENV['GLASSES_DAT_ENABLED'] == '1'
# The Mock Device Kit is for Debug/simulator testing. It is linked with the
# toolkit unless GLASSES_DAT_MOCK_DEVICE=0, and the Swift code that uses it is
# compiled only in Debug.
glasses_mock_device = glasses_dat_enabled && ENV['GLASSES_DAT_MOCK_DEVICE'] != '0'

Pod::Spec.new do |s|
  s.name           = 'ExpoMetaGlasses'
  s.version        = package['version']
  s.summary        = 'Meta AI glasses as a LiveDeviceAdapter for Expo (iOS).'
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'glasses-live contributors'
  s.homepage       = 'https://github.com/codepressdev/glasses-live'
  s.source         = { git: 'https://github.com/codepressdev/glasses-live.git' }
  s.static_framework = true
  s.swift_version  = '5.9'
  s.dependency 'ExpoModulesCore'

  # Bridge files are always compiled; Core/Shared holds the plain-Swift stub.
  bridge_sources = ['ExpoMetaGlassesModule.swift', 'ExpoMetaGlassesPreviewView.swift', 'ExpoMetaGlassesAppDelegateSubscriber.swift']

  if glasses_dat_enabled
    # The toolkit's binary frameworks require iOS 17.2.
    s.platforms = { :ios => '17.2' }
    s.source_files = bridge_sources + ['Core/**/*.swift']

    vendor_dir = File.join(__dir__, 'vendor')
    frameworks = ['MWDATCore', 'MWDATCamera']
    frameworks << 'MWDATMockDevice' if glasses_mock_device
    missing = frameworks.reject { |f| File.directory?(File.join(vendor_dir, "#{f}.xcframework")) }
    unless missing.empty?
      fetch = File.join(__dir__, '..', 'scripts', 'fetch-meta-wearables-toolkit.sh')
      Pod::UI.puts "[ExpoMetaGlasses] Fetching Meta Wearables toolkit frameworks: #{missing.join(', ')}"
      system('bash', fetch, vendor_dir, *frameworks) || raise("[ExpoMetaGlasses] #{fetch} failed; see its output above.")
    end
    s.vendored_frameworks = frameworks.map { |f| "vendor/#{f}.xcframework" }
    s.preserve_paths = 'vendor/**/*'
    s.pod_target_xcconfig = {
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => '$(inherited) GLASSES_DAT_ENABLED',
      'DEFINES_MODULE' => 'YES'
    }
  else
    s.platforms = { :ios => '15.1' }
    s.source_files = bridge_sources + ['Core/Shared/**/*.swift']
    s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  end
end
