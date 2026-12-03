Pod::Spec.new do |s|
  s.name = 'ArrflixAccess'
  s.version = '0.1.0'
  s.summary = 'Native WebKit cookie access for Arrflix'
  s.description = s.summary
  s.homepage = 'https://github.com/elijcoch/arrflix'
  s.license = { :type => 'MIT' }
  s.author = 'Arrflix'
  s.source = { :git => 'https://github.com/elijcoch/arrflix.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
