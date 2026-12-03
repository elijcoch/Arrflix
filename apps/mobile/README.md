# Arrflix for iPhone

Arrflix for iPhone uses Expo SDK 58 and connects to your own Arrflix server. On first launch, enter your server's address (the one you use in a browser), then sign in with an email code, a device code (from **Link a device** on a signed-in device), or the owner code. Servers protected by Cloudflare Access open their Access sign-in page instead.

To prefill the address, build with `EXPO_PUBLIC_ARRFLIX_URL=https://stream.example.com` (the GitHub workflow has a `server_url` input for this).

## Run on the iOS Simulator

On a Mac with Xcode 26.4 or newer, an iOS Simulator runtime, CocoaPods, and Node.js 24, run these commands from the repository root.

```sh
npm ci
cd apps/mobile
npx expo run:ios --device
```

Choose an iPhone simulator when prompted. Expo generates the native project, installs the app, and starts Metro. Keep the Metro terminal running while developing.

## Install on your iPhone from Xcode

Connect and trust your iPhone, with iOS 16.4 or newer. In Xcode, add your Apple account under **Settings → Accounts**. From the repository root, run:

```sh
npm ci
cd apps/mobile
npx expo prebuild --platform ios --clean --no-install
(cd ios && pod install)
open ios/Arrflix.xcworkspace
npx expo start
```

Select the **Arrflix** target, choose your team under **Signing & Capabilities**, and enable **Automatically manage signing**. Select your iPhone as the destination and press **Run**. Enable **Settings → Privacy & Security → Developer Mode** on the phone if prompted. The assigned team must be able to sign the app's bundle identifier (`ios.bundleIdentifier` in `app.json`; change it to one you own). [Expo device build and signing instructions](https://docs.expo.dev/more/expo-cli/#ios-development-signing)

## Install an EAS internal build

The EAS `preview` profile builds a signed, standalone app. Use an Expo account and an Apple Developer Program team eligible for ad hoc distribution. From the repository root:

```sh
npm ci
cd apps/mobile
npx eas-cli@latest login
npx eas-cli@latest init
npx eas-cli@latest device:create
npx eas-cli@latest build --platform ios --profile preview
```

Open the device registration link on your iPhone before starting the build. Follow the signing prompts, then open the finished build’s install link on your registered iPhone. For a cloud-built simulator app, use `npx eas-cli@latest build --platform ios --profile simulator`. [Expo internal distribution instructions](https://docs.expo.dev/build/internal-distribution/)

## Sideload the unsigned IPA

1. After the workflow is on the repository’s default branch, open **Actions → Build unsigned Arrflix iOS IPA → Run workflow**. Select the branch you want to build.
2. Open the completed run, download **Arrflix-unsigned** under **Artifacts**, and extract `Arrflix-unsigned.ipa` from the GitHub artifact ZIP.
3. In SideStore or AltStore Classic, open **My Apps**, tap **+**, and select the IPA in Files. For Sideloadly, connect your iPhone, add the IPA in the desktop app, and start the install with your Apple account. The sideloading tool signs the app during installation. [SideStore](https://docs.sidestore.io/docs/installation/install.html), [AltStore Classic](https://faq.altstore.io/altstore-classic/your-altstore), [Sideloadly](https://sideloadly.io/faq.html)

## Playback

AVPlayer fetches debrid media straight from the provider's CDN. Private playlists (TorBox HLS and media-server streams) are served by your Arrflix server with the app's session. If AVPlayer cannot decode a selected release, open **Sources and quality** and choose another one. The subtitle picker shows tracks available in the current media. Viewing progress uses the same history API as the web app.
