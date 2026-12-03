/**
 * The owner app as an installable web app, for call alerts on the phone (iPhone needs Add to Home Screen first).
 * The service worker only shows pushes and opens the call on tap. It has no fetch handler and caches nothing,
 * so the app shell, the API and sign-in work exactly as before.
 * It also answers the page's "is this phone subscribed?" question ("otto-push"), so the page itself never calls
 * the push manager while it loads: in WebKit that call can freeze the page when the push service doesn't answer.
 */
export const SERVICE_WORKER = `"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (error) { data = {}; }
  const url = typeof data.url === "string" && data.url.startsWith("/app") ? data.url : "/app";
  event.waitUntil(self.registration.showNotification(data.title || "Call Otto", {
    body: data.body || "",
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    requireInteraction: data.urgent === true,
    icon: "/assets/icon-192.png",
    badge: "/assets/icon-192.png",
    data: { url },
  }));
});
self.addEventListener("message", (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  if (data.type !== "otto-push" || !port) return;
  event.waitUntil((async () => {
    try {
      const subscription = await self.registration.pushManager.getSubscription();
      const json = subscription ? subscription.toJSON() : null;
      if (data.op === "unsubscribe" && subscription) await subscription.unsubscribe();
      port.postMessage({ ok: true, subscription: json });
    } catch (error) {
      port.postMessage({ ok: false });
    }
  })());
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "/app", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin + "/app") && "navigate" in client) {
        const moved = await client.navigate(target).catch(() => null);
        if (moved) {
          await moved.focus();
          return;
        }
      }
    }
    await self.clients.openWindow(target);
  })());
});
`;

export const WEB_MANIFEST = JSON.stringify({
  name: "Call Otto",
  short_name: "Call Otto",
  description: "Who called, and who's waiting on you.",
  id: "/app",
  start_url: "/app",
  // The whole site, not just /app: sign-in (/login, /signup) opens inside the Home Screen app too. With scope /app,
  // iPhone drew its own browser bar over our header there and the field being typed in hid under the keyboard.
  scope: "/",
  display: "standalone",
  background_color: "#faf8f1",
  theme_color: "#faf8f1",
  icons: [
    { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/assets/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});
