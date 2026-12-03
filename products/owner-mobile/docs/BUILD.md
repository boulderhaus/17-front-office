# Call Otto app: build and release

Capacitor 8 around the live owner app at `https://callotto.co/app`. Native: APNs/FCM call alerts, a tap opens the call,
Call and Map open the phone's dialer and maps app, emailed sign-in and call links open in the app, the sign-in stays.
The app needs the server's `PUSH_ENABLED` work deployed (products/ai-front-office); everything else is the same web app.

## Build

```bash
cd products/owner-mobile
npm ci
npm run sync            # production: loads https://callotto.co/app
npm run assets          # icons and splash from the mascot (Python 3 + Pillow); only after `cap add`
```

The native shell (ios/App/App/OttoShell.swift, OttoBridgeViewController.swift): the owner app, sign-in and sign-up stay
in the web view; every other page opens in the in-app browser sheet with its own Done; files go to the share sheet;
a loading screen covers the first load; pull to refresh on Calls, Jobs and Calendar; the back swipe between app screens.
From the web app, `OttoShell.openSecure({ url })` opens Checkout or billing in a private sheet. Locked down: only
callotto.co, checkout.stripe.com and billing.stripe.com, https on the default port; only from the app's own /app or
/signup page at exactly https://callotto.co (and never a
frame: every plugin call from a frame is dropped); the app adds `?state=<random>` to the address and accepts only a
return to `callotto://checkout/...` or `callotto://billing/...` carrying that same `state` (the server must echo it).
It resolves `{ url, cancelled: false }` for that return and `{ cancelled: true }` for anything else.
The keyboard's form bar is hidden by the shell itself (OttoBridgeViewController.hideFormBar): @capacitor/keyboard
left fields under the keyboard in this app's layout.

- Simulator against a local server: `npm run sync:local` (http://localhost:8799/app), then `npm run ios:sim`.
  Use the Debug build for that: a Release build trusts only https://callotto.co (exact origin), so it opens any other
  server in the browser sheet and its pages get no plugins.
- Release (iOS), unattended: `node scripts/ios-profile.mjs` once (installs the "Call Otto App Store" profile for the
  team's distribution certificate in the build keychain), then `scripts/testflight.sh <build number>`: sync, archive,
  export, check the IPA (production push, app links, bundle id, build number, loads https://callotto.co/app) and upload
  to TestFlight. It never submits for review. Archives and logs land in `~/.cache/callotto-ios`.
- Store listing: `node store/asc-apply.mjs` (dry run) or `--apply` writes metadata.json to App Store Connect;
  `--review` also writes App Review notes, contact and demo login from the environment.
  `node store/asc-screenshots.mjs --apply` uploads the six 6.9-inch screenshots (`--replace` swaps existing ones).
  Screenshots: `node store/gen.mjs && node store/cards.mjs && sh store/render.sh` (07 owner texts, 08 missed-call
  stats, 09 Chase: not app screens; the contact sheet shows 01 to 09). Header: `node store/header.mjs` (art only, no words).
- Android debug APK: `npm run sync && npm run android:debug` (needs JDK 21 and the Android SDK, see below).
- Android release: `cd android && ./gradlew bundleRelease` with the upload key in `android/keystore.properties`
  (never committed), then upload the .aab in Play Console.

## Android toolchain (not on the build Mac yet)

```bash
brew install --cask temurin@21 android-commandlinetools
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
yes | sdkmanager --licenses
sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.0.0"
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
```

FCM needs `android/app/google-services.json` from the Firebase project (not committed).

## Server switches

See products/ai-front-office/README.md, step 15: `PUSH_ENABLED`, `APNS_*`, `FCM_SERVICE_ACCOUNT_JSON`, `OWNER_APP_*`.
