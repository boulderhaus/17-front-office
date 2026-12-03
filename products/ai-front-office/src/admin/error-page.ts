import { ICON_LINKS } from "./icons.js";
import { BACK_TO_TYPING_LINK, CODE_FAILED_LINK, codeChunks, IPHONE_BLOCKED_LINE, IPHONE_SETTINGS_LINK, IPHONE_TYPE_LINE, IPHONE_TYPE_NOTE, SETTINGS_ARROW_LINE, VERIZON_APP_LINE, OLDER_IPHONE_LINE, RETRY_CODE_LINE, SETTINGS_OFF_LINE, SETTINGS_ON_STEPS, SWITCH_CARRIERS_LINE, SWITCH_INSTEAD_LINE } from "../domain/forwarding-steps.js";
import { escapeHtml as e } from "./render.js";

/**
 * A browser that asked for a page and hit an error gets a page, never raw JSON: the app's paper and ink, one line on
 * what happened, and a way back. JSON clients (the owner app's API, webhooks, voice tools) keep the JSON error.
 */
export function renderErrorPage(input: { status: number; title: string; message: string; back: { href: string; label: string } }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${e(input.title)} · Call Otto</title><style>
:root{--ink:#0b2545;--paper:#faf8f1;--muted:#5d6676;--yellow:#e9f447;--border:#e6e1d3}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:var(--paper);color:var(--ink);font:400 17px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;align-items:center;min-height:56px;padding:0 16px;border-bottom:1px solid var(--border)}
.brand{display:inline-flex;align-items:center;gap:10px;min-height:44px;color:var(--ink);font-weight:650;font-size:18px;text-decoration:none}.brand em{font-family:Georgia,serif;font-style:italic;font-weight:600}.brand b{display:block;width:32px;height:32px;border-radius:9px;overflow:hidden;background:var(--yellow)}.brand b img{display:block;width:100%;height:100%}
main{max-width:34rem;margin:0 auto;padding:48px 16px}
h1{margin:0 0 8px;font-size:28px;line-height:1.2;letter-spacing:-.01em;text-wrap:balance}
p{margin:0 0 24px;color:var(--muted)}
.back{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 20px;border-radius:10px;background:var(--yellow);color:var(--ink);font-weight:650;text-decoration:none}
a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
</style></head><body><header><a class="brand" href="/"><b aria-hidden="true"><img src="/assets/otto-head.png" alt="" width="32" height="32"></b><span>Call&nbsp;<em>Otto</em></span></a></header><main><h1>${e(input.title)}</h1><p>${e(input.message)}</p><a class="back" href="${e(input.back.href)}">${e(input.back.label)}</a></main></body></html>`;
}

/**
 * The phone side of the computer's QR (and the "Email me these steps" link): one forwarding code for one business
 * number, big, with the one way this phone can dial it (Android: a link that opens the dialer filled in; iPhone:
 * typed on the Phone keypad, shown in keypad groups and never offered as a copy, because iOS 27 blocks a pasted
 * forwarding code). One code per screen, never two that could be dialed as one string:
 * when our test found every call still forwarded, the clear code comes first and "Next" opens the shop's code.
 * The code is always the page. `settings` (every call, or clearing it, on a GSM-family iPhone; forwardingSteps
 * decides) adds the iPhone's Call Forwarding switch under it as the other way: on an iPhone as "Or use iPhone
 * Settings instead", elsewhere behind "Code didn't work?". An iPhone also gets what to do after "Call Forwarding Link
 * Blocked" (close the Phone app, open it again, type the code).
 */
export function renderDialHandoff(input: { businessNumber: string; code: string | null; what: string; dialLink: string | null; device: "iphone" | "android" | "other"; family?: string | null; clearFirst?: { code: string; dialLink: string | null } | null; nextHref?: string | null; settings?: { ottoNumber: string; digits: string } | null; retry?: "clear" | "clear_again" | "instead" | "help" | null; moreCodes?: string[]; voicemail?: boolean }): string {
  const clearing = Boolean(input.clearFirst);
  const iphone = input.device === "iphone";
  // Ring first that never rang, tried again: the all-forwarding clear code, another code, or no more codes.
  const retry = input.retry ?? null;
  const code = clearing ? input.clearFirst!.code : input.code;
  const link = clearing ? input.clearFirst!.dialLink : input.dialLink;
  // What the carrier shows once a code goes through, said before they dial it.
  const after = input.family === "verizon" ? "You’ll hear a tone. Hang up and come back here." : input.device === "iphone" ? "Your carrier shows a gray box that says Succeeded. Tap Dismiss and come back here." : "Your phone shows a message that it worked. Close it and come back here.";
  const how = input.device === "android" && link ? `<a class="back" href="${e(link)}">Tap to dial</a><p class="next">Then tap Call.</p>`
    : input.device === "iphone" ? `<p class="next">${e(IPHONE_TYPE_NOTE)}</p>`
      : `<p class="next">Dial it in your Phone app’s keypad and tap Call.</p>`;
  // Ring first on a cell carrier: the other two codes (unreachable, busy), typed after the first, one at a time.
  const codeBox = (value: string): string => iphone ? `<div class="code typed">${codeChunks(value).map((chunk) => `<span>${e(chunk)}</span>`).join(" ")}</div>` : `<div class="code">${e(value)}</div>`;
  const more = !clearing && retry !== "help" && input.moreCodes?.length ? `<p class="next">Then type these two the same way, one at a time. Code 2 of 3 (phone off or no signal):</p>${codeBox(input.moreCodes[0]!)}${input.moreCodes[1] ? `<p class="next">Code 3 of 3 (declined or on a call):</p>${codeBox(input.moreCodes[1])}` : ""}` : "";
  const next = clearing && input.nextHref ? `<a class="back alt" href="${e(input.nextHref)}">Next: your code</a>` : "";
  const lead = clearing
    ? (retry === "clear_again" ? "Your phone still never rang. Dial this first to clear all forwarding." : input.voicemail ? "Your voicemail answered the test, so the code didn’t take. Dial this first to clear it." : "Every call is still being forwarded. Dial this first to clear it.")
    : retry === "instead" ? "That code didn’t work on this phone. Try this code instead." : "";
  const codeFlow = retry === "help" && !clearing ? `<p class="next">Ring first didn’t work on this phone.</p><p>On the setup page, tap Call me now and our team helps you set it up. Or pick Otto answers every call.</p>`
    : !code ? `<p>${e(input.what)}</p>`
    : `${lead ? `<p class="next">${e(lead)}</p>` : ""}${iphone ? `<p>${e(IPHONE_TYPE_LINE)}</p><div class="code typed" role="text" aria-label="${e(code.split("").map((char) => (char === "*" ? "star" : char === "#" ? "pound" : char)).join(" "))}">${codeChunks(code).map((chunk) => `<span>${e(chunk)}</span>`).join(" ")}</div>` : `<div class="code">${e(code)}</div>`}${how}<p class="muted">${e(after)}</p>${iphone ? `<p class="blocked">${e(IPHONE_BLOCKED_LINE)}</p>${input.family === "verizon" && code.startsWith("*72") ? `<p class="muted">${e(VERIZON_APP_LINE)}</p>` : ""}` : ""}${more}${next}`;
  const settings = input.settings && code && !(retry === "help" && !clearing) ? input.settings : null;
  // The other way: on a computer-sent page for another phone, closed until the owner taps it, the fix with no Settings first.
  const switchSteps = !settings ? ""
    : clearing ? `<p>${e(SETTINGS_OFF_LINE)}</p>`
      : `<div class="num">${e(settings.ottoNumber)}</div><button type="button" class="back" data-copy="${e(settings.digits)}" hidden>Copy number</button><p class="muted" data-copy-hint>Press and hold the number, tap Copy.</p><ol>${SETTINGS_ON_STEPS.map((step) => `<li>${e(step)}</li>`).join("")}</ol>${iphone ? `<p class="next">${e(SETTINGS_ARROW_LINE)}</p>` : ""}<p class="muted">${e(OLDER_IPHONE_LINE)}</p>`;
  // We couldn't place the carrier: both ways show, and one line says which is which.
  const whichCarrier = input.family === "unknown" || input.family == null ? `<p class="muted">${e(SWITCH_CARRIERS_LINE)}</p>` : "";
  const script = clearing ? "" : `<script src="/assets/copy-number.js" defer></script>`;
  const body = !settings ? codeFlow
    // iPhone, every call, a carrier with the switch: Settings first (no code for iOS to block), the typed code under it.
    : iphone && !clearing ? `<p class="next">No code to type. Copy your Otto line, then:</p>${whichCarrier}${switchSteps}<details class="other"><summary>${e(BACK_TO_TYPING_LINK)}</summary><div class="alt-flow">${codeFlow}</div></details>${script}`
    : iphone ? `${codeFlow}<details class="other"><summary>${e(IPHONE_SETTINGS_LINK)}</summary><div class="alt-flow">${switchSteps}</div></details>`
    : `${codeFlow}<details><summary>${e(CODE_FAILED_LINK)}</summary><div class="alt-flow"><p>${e(RETRY_CODE_LINE)}</p><p class="next">${e(SWITCH_INSTEAD_LINE)}</p>${switchSteps}</div></details>${script}`;
  const heading = retry === "help" && !clearing ? "Let’s set up" : clearing ? "Clear the old forwarding on" : retry === "instead" ? "Try this code on" : settings && iphone ? "Forward calls on" : "Dial this on";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><meta name="format-detection" content="telephone=no"><title>Your forwarding code · Call Otto</title><style>
:root{--ink:#0b2545;--paper:#faf8f1;--muted:#5d6676;--yellow:#e9f447;--border:#e6e1d3}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:var(--paper);color:var(--ink);font:400 17px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
header{display:flex;align-items:center;min-height:56px;padding:0 16px;border-bottom:1px solid var(--border)}
.brand{display:inline-flex;align-items:center;gap:10px;font-weight:650;font-size:18px;color:inherit;text-decoration:none}.brand em{font-family:Georgia,serif;font-style:italic;font-weight:600}.brand b{display:block;width:32px;height:32px;border-radius:9px;overflow:hidden;background:var(--yellow)}.brand b img{display:block;width:100%;height:100%}
main{max-width:34rem;margin:0 auto;padding:28px 16px 48px;display:grid;gap:14px}
h1{margin:0;font-size:24px;line-height:1.25;text-wrap:balance}
.code,.num{padding:14px 8px;border:2px solid var(--ink);border-radius:12px;background:var(--yellow);text-align:center;font:700 clamp(20px,6.4vw,28px)/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;-webkit-user-select:all;overflow-wrap:anywhere}
p{margin:0}.next{font-weight:600}.muted{color:var(--muted);font-size:15px}
ol{margin:0;padding-left:1.3em;display:grid;gap:6px;font-weight:600}
.back{display:flex;align-items:center;justify-content:center;min-height:52px;border-radius:10px;background:var(--ink);color:#fff;font-weight:650;text-decoration:none}
.back.alt{background:#fff;color:var(--ink);border:2px solid var(--ink)}
button.back{width:100%;border:0;font:inherit;font-weight:650;cursor:pointer}button.back[hidden]{display:none}
.num{font-family:inherit;white-space:nowrap}
.blocked{padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:#fff;font-size:15px}
.code.typed{display:grid;justify-items:center;gap:2px;padding:18px 8px;font-size:30px;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;overflow-wrap:normal}.code.typed span{white-space:nowrap}
details.other summary{justify-content:center;min-height:52px;border:2px solid var(--ink);border-radius:10px;background:#fff;text-decoration:none;font-weight:650}
details summary{display:flex;align-items:center;min-height:44px;cursor:pointer;font-weight:600;text-decoration:underline;text-underline-offset:4px}
details .alt-flow{display:grid;gap:14px;padding-top:6px}
summary:focus-visible,button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
</style></head><body><header><span class="brand"><b aria-hidden="true"><img src="/assets/otto-head.png" alt="" width="32" height="32"></b><span>Call&nbsp;<em>Otto</em></span></span></header><main><h1>${heading} ${e(input.businessNumber)}</h1>${body}<p class="muted">This link stops working soon. Get a new one on your computer.</p></main></body></html>`;
}
