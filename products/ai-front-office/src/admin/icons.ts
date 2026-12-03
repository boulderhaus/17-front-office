/**
 * Call Otto's browser-tab and home-screen icons: the mascot's head on brand yellow (scripts/make-icons.py). Walk
 * 12-02: no page linked an icon and /favicon.ico was a 404, so every tab showed the browser's blank page. Every page
 * we render puts these in its <head>; the React app has the same tags in web/index.html.
 */
export const ICON_LINKS = '<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png"><link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">';

/** Icon files the server sends from public/: their path and content type. */
export const ICON_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  "/favicon.ico": { file: "assets/favicon.ico", type: "image/x-icon" },
  "/assets/favicon-32.png": { file: "assets/favicon-32.png", type: "image/png" },
  "/assets/icon-512-maskable.png": { file: "assets/icon-512-maskable.png", type: "image/png" },
  // The brand mark in the sign-in, sign-up, error and app headers, beside the "Call Otto" wordmark.
  "/assets/otto-head.png": { file: "assets/otto-head.png", type: "image/png" },
};
