// The Meta Pixel (src/http/meta-conversions.ts). Served from our origin so no inline script is needed; Meta's own
// fbevents.js comes from connect.facebook.net, which the CSP allows only on the pages that carry this.
// Global Privacy Control: nothing loads.
(function () {
  // The sign-up form's own GPC flag is added by signup-wizard.js, on every render.
  if (navigator.globalPrivacyControl === true) return;
  var idMeta = document.querySelector('meta[name="meta-pixel-id"]');
  var id = idMeta && idMeta.getAttribute("content");
  if (!id || !/^\d+$/.test(id) || window.fbq) return;

  // Meta's standard stub: queue calls until fbevents.js replaces it.
  var fbq = function () {
    if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments);
    else fbq.queue.push(arguments);
  };
  window.fbq = fbq;
  if (!window._fbq) window._fbq = fbq;
  fbq.push = fbq;
  fbq.loaded = true;
  fbq.version = "2.0";
  fbq.queue = [];
  var script = document.createElement("script");
  script.async = true;
  script.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(script);

  fbq("init", id);
  fbq("track", "PageView");

  // The web card step's success page: the same event_id the server sends, so Meta counts one sign-up.
  var subscribeMeta = document.querySelector('meta[name="meta-pixel-subscribe"]');
  if (subscribeMeta) {
    try {
      var subscribe = JSON.parse(subscribeMeta.getAttribute("content") || "null");
      if (subscribe && subscribe.eventId) {
        fbq("track", "Subscribe", { value: subscribe.value, currency: subscribe.currency }, { eventID: subscribe.eventId });
      }
    } catch (error) {
      // A malformed value sends nothing.
    }
  }
})();
