#!/bin/bash
# Archive, export, check and upload one TestFlight build of Call Otto for iPhone (co.callotto.app).
# Adapted from 5-mental/ios/scripts/build-and-upload.sh. Signs with the team's distribution certificate in the build
# keychain and the App Store profile node scripts/ios-profile.mjs installed (its name is in ~/.cache/callotto-ios/profile-name). Uploading puts the build in
# TestFlight only; it never submits for review. Logs go to files and every status is judged, not piped away.
#   scripts/testflight.sh <build number> [--no-upload]
set -euo pipefail
cd "$(dirname "$0")/.."
BUILD="${1:?usage: scripts/testflight.sh <build number> [--no-upload]}"
UPLOAD=1; [ "${2:-}" = "--no-upload" ] && UPLOAD=0
# The App Store build always loads production.
unset CALLOTTO_SERVER_URL CALLOTTO_APP_ID
SERVER_URL="https://callotto.co/app"
STATE="$HOME/.cache/callotto-ios"; mkdir -p "$STATE"
ARCHIVE="$STATE/CallOtto-$BUILD.xcarchive"; EXPORT="$STATE/export-$BUILD"
PROFILE=$(head -1 "$STATE/profile-name" 2>/dev/null || true)
[ -n "$PROFILE" ] || { echo "no profile name in $STATE/profile-name: run node scripts/ios-profile.mjs first"; exit 1; }
# The export options name the same profile; the checked-in plist is the template.
cp ios/ExportOptions.plist "$STATE/ExportOptions-$BUILD.plist"
/usr/libexec/PlistBuddy -c "Set :provisioningProfiles:co.callotto.app $PROFILE" "$STATE/ExportOptions-$BUILD.plist"
echo "== Call Otto iOS build $BUILD ($(git rev-parse --short HEAD)) =="
# shellcheck disable=SC1090
source "$HOME/.secrets/apple/build-keychain.env"
security unlock-keychain -p "$MBB_BUILD_KEYCHAIN_PASSWORD" "$MBB_BUILD_KEYCHAIN"
[ -d node_modules ] || npm ci --no-audit --no-fund > "$STATE/npm-$BUILD.log" 2>&1
node scripts/prepare-www.mjs
npx cap sync ios > "$STATE/sync-$BUILD.log" 2>&1 || { echo "cap sync failed (log: $STATE/sync-$BUILD.log)"; exit 1; }
# Start from nothing so a failed archive never falls back to an older one.
rm -rf "$ARCHIVE" "$EXPORT"
set +e
nice -n 10 xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE" -derivedDataPath "$STATE/DerivedData" CURRENT_PROJECT_VERSION="$BUILD" \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="iPhone Distribution" PROVISIONING_PROFILE_SPECIFIER="$PROFILE" DEVELOPMENT_TEAM=3D8C673T25 \
  archive > "$STATE/archive-$BUILD.log" 2>&1
set -e
grep -E "error:|ARCHIVE (SUCCEEDED|FAILED)" "$STATE/archive-$BUILD.log" | tail -5
grep -q "ARCHIVE SUCCEEDED" "$STATE/archive-$BUILD.log" && [ -d "$ARCHIVE" ] || { echo "archive failed (log: $STATE/archive-$BUILD.log)"; exit 1; }
set +e
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportPath "$EXPORT" -exportOptionsPlist "$STATE/ExportOptions-$BUILD.plist" > "$STATE/export-$BUILD.log" 2>&1
set -e
grep -E "error:|EXPORT (SUCCEEDED|FAILED)" "$STATE/export-$BUILD.log" | tail -5
IPA=$(find "$EXPORT" -maxdepth 1 -name '*.ipa' | head -1); [ -n "$IPA" ] || { echo "ipa missing (log: $STATE/export-$BUILD.log)"; exit 1; }
# Check the IPA itself, not the settings that were meant to produce it.
rm -rf "$EXPORT/check" && mkdir -p "$EXPORT/check" && unzip -q "$IPA" -d "$EXPORT/check"
APPDIR=$(find "$EXPORT/check/Payload" -maxdepth 1 -name '*.app' | head -1)
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$APPDIR/Info.plist" 2>/dev/null; }
ENT=$(codesign -d --entitlements - --xml "$APPDIR" 2>/dev/null | plutil -p - 2>/dev/null)
echo "$ENT" | grep -q '"aps-environment" => "production"' || { echo "aps-environment is not production"; exit 1; }
echo "$ENT" | grep -Eq '"get-task-allow" => (1|true)$' &&{ echo "IPA still has get-task-allow"; exit 1; }
echo "$ENT" | grep -q 'applinks:callotto.co' || { echo "associated domains missing"; exit 1; }
echo "$ENT" | grep -q 'webcredentials:callotto.co' || { echo "webcredentials missing from the IPA (the Apple/Google sign-in return needs it)"; exit 1; }
echo "$ENT" | grep -q '"com.apple.developer.usernotifications.time-sensitive" => true' || { echo "Time Sensitive notifications entitlement missing (urgent alerts wouldn't break through Focus)"; exit 1; }
echo "$ENT" | grep -A1 '"com.apple.developer.applesignin" =>' | grep -q '0 => "Default"' || { echo "Sign in with Apple entitlement missing from the IPA"; exit 1; }
[ "$(plist MinimumOSVersion)" = "17.4" ] || { echo "minimum iOS is $(plist MinimumOSVersion), not 17.4"; exit 1; }
[ "$(plist CFBundleIdentifier)" = "co.callotto.app" ] || { echo "wrong bundle id $(plist CFBundleIdentifier)"; exit 1; }
[ "$(plist CFBundleVersion)" = "$BUILD" ] || { echo "build number is $(plist CFBundleVersion), not $BUILD"; exit 1; }
[ "$(plist CFBundleDisplayName)" = "Call Otto" ] || { echo "display name is $(plist CFBundleDisplayName)"; exit 1; }
[ "$(plist ITSAppUsesNonExemptEncryption)" = "false" ] || { echo "ITSAppUsesNonExemptEncryption is not false"; exit 1; }
[ -f "$APPDIR/PrivacyInfo.xcprivacy" ] || { echo "PrivacyInfo.xcprivacy missing from the app"; exit 1; }
LOADS=$(plutil -extract server.url raw "$APPDIR/capacitor.config.json" 2>/dev/null || true)
[ "$LOADS" = "$SERVER_URL" ] || { echo "the app loads '$LOADS', not $SERVER_URL"; exit 1; }
echo "  co.callotto.app $(plist CFBundleShortVersionString) ($BUILD) · loads $LOADS · iOS $(plist MinimumOSVersion)+ · entitlements ok (incl. Sign in with Apple)"
rm -rf "$EXPORT/check"
git rev-parse HEAD > "$STATE/build-$BUILD.commit"
if [ "$UPLOAD" = 1 ]; then
  # shellcheck disable=SC1090
  source "$HOME/.secrets/apple/apple.env"
  KEY_ID="${ASC_UPLOAD_KEY_ID:-HKY333Q8VA}"
  set +e
  xcrun altool --upload-app --type ios -f "$IPA" --apiKey "$KEY_ID" --apiIssuer "$ASC_ISSUER_ID" \
    --p8-file-path "$HOME/.secrets/apple/AuthKey_$KEY_ID.p8" > "$STATE/upload-$BUILD.log" 2>&1
  STATUS=$?
  set -e
  grep -E "UPLOAD|ERROR|error|uploaded" "$STATE/upload-$BUILD.log" | head -5
  [ "$STATUS" = 0 ] || { echo "upload failed (status $STATUS; log: $STATE/upload-$BUILD.log)"; exit 1; }
  echo "uploaded build $BUILD to TestFlight; Apple processes it next (not submitted for review)"
fi
