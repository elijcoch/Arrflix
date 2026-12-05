// Android release settings for Arrflix: signs release builds with your own key and picks CPU targets.
//
// - Signing: put a keystore and signing.properties in apps/mobile/android-signing/ (gitignored), or set
//   ARRFLIX_UPLOAD_STORE_FILE / ARRFLIX_UPLOAD_KEY_ALIAS / ARRFLIX_UPLOAD_STORE_PASSWORD /
//   ARRFLIX_UPLOAD_KEY_PASSWORD. Without either, release builds fall back to the debug key.
// - CPU targets: ARRFLIX_ANDROID_ABIS (default "arm64-v8a", which every current Samsung phone uses).
const { withAppBuildGradle, withGradleProperties } = require('expo/config-plugins');

const SIGNING_BLOCK = `
def arrflixSigning = new Properties()
def arrflixSigningFile = rootProject.file("../android-signing/signing.properties")
if (arrflixSigningFile.exists()) arrflixSigningFile.withInputStream { arrflixSigning.load(it) }
def arrflixSigningValue = { String name -> System.getenv(name) ?: arrflixSigning.getProperty(name) }
def arrflixStoreFile = arrflixSigningValue("ARRFLIX_UPLOAD_STORE_FILE")
`;

module.exports = function withAndroidRelease(config) {
  config = withGradleProperties(config, (mod) => {
    const set = (key, value) => {
      mod.modResults = mod.modResults.filter((item) => !(item.type === 'property' && item.key === key));
      mod.modResults.push({ type: 'property', key, value });
    };
    set('reactNativeArchitectures', process.env.ARRFLIX_ANDROID_ABIS || 'arm64-v8a');
    return mod;
  });

  return withAppBuildGradle(config, (mod) => {
    let gradle = mod.modResults.contents;
    if (gradle.includes('arrflixSigning')) return mod;
    gradle = gradle.replace(/^android \{/m, `${SIGNING_BLOCK}\nandroid {`);
    gradle = gradle.replace(/signingConfigs \{\n(\s*)debug \{/, (match, indent) => `signingConfigs {
${indent}release {
${indent}    if (arrflixStoreFile) {
${indent}        storeFile rootProject.file("../android-signing/" + arrflixStoreFile).exists()
${indent}            ? rootProject.file("../android-signing/" + arrflixStoreFile) : file(arrflixStoreFile)
${indent}        storePassword arrflixSigningValue("ARRFLIX_UPLOAD_STORE_PASSWORD")
${indent}        keyAlias arrflixSigningValue("ARRFLIX_UPLOAD_KEY_ALIAS")
${indent}        keyPassword arrflixSigningValue("ARRFLIX_UPLOAD_KEY_PASSWORD")
${indent}    }
${indent}}
${indent}debug {`);
    // The release build type points at the debug key in the template; use ours when present.
    gradle = gradle.replace(/(release \{[^{}]*?)signingConfig signingConfigs\.debug/, '$1signingConfig arrflixStoreFile ? signingConfigs.release : signingConfigs.debug');
    mod.modResults.contents = gradle;
    return mod;
  });
};
