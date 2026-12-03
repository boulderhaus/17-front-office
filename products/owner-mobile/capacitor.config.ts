import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Call Otto for iPhone and Android.
 *
 * The app loads the live owner app (https://callotto.co/app) rather than a bundled copy: sign-in is server-rendered
 * (/login, email links), the session is an HttpOnly first-party cookie, and every API, recording and Stripe path is
 * same-origin. A bundled copy at capacitor://localhost would make each of those cross-site, and WKWebView drops
 * third-party cookies. The bundled www/ holds only the screen shown when the phone is offline (errorPath).
 *
 * CALLOTTO_SERVER_URL points a build at another server (http://localhost:8799/app for the simulator).
 * CALLOTTO_APP_ID overrides the bundle id (Brock decides; co.callotto.app is the suggestion).
 */
const serverUrl = process.env.CALLOTTO_SERVER_URL ?? "https://callotto.co/app";
const server = new URL(serverUrl);

const config: CapacitorConfig = {
  appId: process.env.CALLOTTO_APP_ID ?? "co.callotto.app",
  appName: "Call Otto",
  webDir: "www",
  // The server shows only email sign-in to this marker (Google refuses web views) and keeps the app signed in.
  appendUserAgent: "CallOttoApp/1.0",
  backgroundColor: "#faf8f1",
  server: {
    url: serverUrl,
    cleartext: server.protocol === "http:",
    // Only Call Otto's own pages stay inside the app; anything else (Stripe, Google Maps, help links) opens in the browser.
    allowNavigation: [server.hostname],
    errorPath: "offline.html",
  },
  ios: {
    contentInset: "never",
    // Swipe back and forward like Safari.
    allowsLinkPreview: false,
  },
  android: {
    allowMixedContent: false,
  },
  plugins: {
    // Show the banner while the app is open too; the call list refreshes underneath it.
    PushNotifications: { presentationOptions: ["badge", "sound", "alert"] },
    SplashScreen: { launchShowDuration: 800, launchAutoHide: true, backgroundColor: "#faf8f1", showSpinner: false, androidScaleType: "CENTER_INSIDE" },
    StatusBar: { style: "LIGHT", backgroundColor: "#faf8f1", overlaysWebView: false },
    // Hides the form bar over the keyboard (on by default when the plugin loads); the web view keeps its own
    // scroll-to-the-field behaviour (resize "none") and the keyboard stays light like the rest of the app.
    Keyboard: { resize: "none", style: "LIGHT" },
  },
};

export default config;
