// The Safari return page (src/http/app-handoff.ts renderHandoffReturn): try the "Open Call Otto" link once by itself.
// Safari asks before opening the app; if that's dismissed, the button is still there.
(() => {
  const link = document.getElementById("open-app");
  const href = link && link.getAttribute("href");
  if (href && href.startsWith("callotto://")) setTimeout(() => { window.location.href = href; }, 300);
})();
