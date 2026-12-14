require 'json'
require 'rubygems/version'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))
minimum_ios_version = '14.0'
if respond_to?(:min_ios_version_supported, true)
  minimum_ios_version = [
    Gem::Version.new(minimum_ios_version),
    Gem::Version.new(min_ios_version_supported.to_s),
  ].max.to_s
end

Pod::Spec.new do |spec|
  spec.name = 'DiminaReactNative'
  spec.version = package['version']
  spec.summary = package['description']
  spec.homepage = 'https://github.com/didi/dimina'
  spec.license = { :type => 'MIT', :file => 'LICENSE' }
  spec.authors = 'Endless'
  # This private adapter is consumed as a local development pod, not a remote release.
  spec.source = { :path => '.' }
  spec.platforms = { :ios => minimum_ios_version }
  spec.requires_arc = true
  spec.source_files = 'ios/bridge/*.{h,m,mm}'
  spec.public_header_files = 'ios/bridge/RNDiminaHost.h'
  spec.private_header_files = 'ios/bridge/RNDimina.h'
  spec.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
  }

  if ENV['RCT_NEW_ARCH_ENABLED'] == '1'
    unless respond_to?(:install_modules_dependencies, true)
      raise 'DiminaReactNative TurboModule requires React Native >= 0.71 and install_modules_dependencies; load react_native_pods.rb in the host Podfile'
    end
    install_modules_dependencies(spec)
  else
    spec.dependency 'React-Core'
  end
end
