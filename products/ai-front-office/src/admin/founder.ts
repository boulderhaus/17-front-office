import type { FounderAccount } from "../adapters/founder-calendar.js";
import { maskEmail, slotDayLabel, slotFullLabel, slotTimeLabel, zoneLabel, type FounderSlot } from "../domain/founder-booking.js";
import { COMPANY } from "./footer.js";
import { adminPage, authPage, escapeHtml, type AdminChrome } from "./render.js";

const BOOKING_STYLE = `<style>
.booking .zone{font:700 16px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif;margin:0 0 14px}
.slotday{margin:0 0 20px}.slotday:last-child{margin-bottom:0}
.slotday h2{margin:0 0 10px;font:800 17px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif}
.slotgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}
.authpage .publicform .slotgrid button{min-height:52px;padding:12px 10px;background:var(--white);color:var(--blue);box-shadow:3px 3px 0 var(--blue);font-size:17px;text-transform:none;letter-spacing:0}
.authpage .publicform .slotgrid button:hover,.authpage .publicform .slotgrid button:focus-visible{background:#fff;transform:translate(2px,2px);box-shadow:1px 1px 0 var(--blue)}
.booking .publicform>p.done{margin:0 0 10px;text-wrap:balance;font:900 24px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.02em}
.booking .publicform>p{margin:0 0 8px;font:600 17px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}.booking .publicform>p:last-child{margin:0}
.nowrap{white-space:nowrap}
.booking .heads{margin:0 0 18px;padding:16px;background:#fff;border:3px solid var(--red);font:600 16px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}.booking .heads p{margin:0}.booking .heads p+p{margin-top:4px}.booking .heads a{display:inline-flex;align-items:center;min-height:44px;color:var(--blue);font-weight:800;text-underline-offset:4px}
.booking .publicform button[hidden]{display:none}.booking .callat{margin:0 0 22px}.booking .callat>p{margin:0 0 12px;font:600 16px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}
.backtoapp{margin:18px 0 14px}.backtoapp .button{display:flex;align-items:center;justify-content:center;min-height:52px;padding:12px 18px;border:0;border-radius:12px;box-shadow:none;background:#0b2545;color:#fff;text-decoration:none;text-transform:none;letter-spacing:0;transition:none;font:650 17px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.backtoapp .button:hover{background:#16365e;transform:none;box-shadow:none}.backtoapp .button:focus-visible{outline:2px solid #0b2545;outline-offset:3px;transform:none;box-shadow:none}
</style>`;

/**
 * `back`: the visitor is signed in to Call Otto, so the header links back into the app (/app, or /app/start while setup
 * isn't done) instead of "Sign in" (walk 11-30: "Sign in" on top while signed in, and no way back).
 */
function pageWith(title: string, eyebrow: string, heading: string, body: string, lede = "", back: string | null = null): string {
  return authPage(title, { header: back ? { back } : "login", eyebrow, heading, lede, style: BOOKING_STYLE, body: `<div class="booking">${body}</div>` });
}

export type FounderBookingView = (
  /**
   * `reachesOtto`: the number we'd call sends every call to Otto right now (one-phone shops on every call), so the
   * page asks for another number (`callAt`), with what the owner typed and why it was refused.
   */
  | { state: "pick"; token: string; businessName: string; timeZone: string; slots: FounderSlot[]; taken?: boolean; reachesOtto?: { number: string } | null; callAt?: { typed: string; error: string } | null }
  /** `reachesOtto`: our call would still reach Otto, so the page says to switch to Ring my phone first first (`href`). */
  | { state: "booked"; slot: FounderSlot; timeZone: string; callNumber: string | null; justBooked: boolean; reachesOtto?: { href: string } | null }
  | { state: "expired" }
  | { state: "reply"; reason: "no_calendar" | "unavailable" | "nothing_open" }
) & { back?: string | null };

/** The way back into the app from a booking page: a button, so nobody is stranded on "You're set". */
const backButton = (href: string): string => `<p class="backtoapp"><a class="button" href="${escapeHtml(href)}">Back to Call Otto</a></p>`;

/** /book-setup: pick a 10-minute call with our team, shown in the owner's own time zone. */
export function renderFounderBooking(view: FounderBookingView): string {
  const back = view.back ?? null;
  const page = (title: string, eyebrow: string, heading: string, body: string, lede = ""): string => pageWith(title, eyebrow, heading, body, lede, back);
  if (view.state === "expired") {
    return page("Link expired", "Setup call", "This link has expired.", `<p class="authnote">Reply to our team’s email and we’ll find a time with you.</p>`, `<p>Booking links work for 7 days.</p>`);
  }
  if (view.state === "reply") {
    // Our team's address, never "reply to our email": an owner who came from the app may never have got one (walk 12).
    const why = view.reason === "nothing_open"
      ? "Our team’s open times are full this week."
      : view.reason === "unavailable" ? "We couldn’t load our team’s open times just now." : "Online booking isn’t open yet.";
    return page("Book a setup call", "Setup call", "Email us a good time.", "", `<p>${why} Email <a class="textlink" href="mailto:${COMPANY.email}">${COMPANY.email}</a> with a good time and we’ll call you.</p>`);
  }
  if (view.state === "booked") {
    const when = slotFullLabel(view.slot.start, view.timeZone);
    const call = view.callNumber ? `Our team will call you at <span class="nowrap">${escapeHtml(view.callNumber)}</span>.` : "Our team will call you.";
    const sent = view.justBooked ? `<p>We emailed you a calendar invite.</p>` : "";
    // The number we call sends every call to Otto (walk 12: the team's setup call would have reached Otto).
    const heads = view.reachesOtto && view.callNumber
      ? `<div class="heads" role="status"><p><strong>Otto answers every call to <span class="nowrap">${escapeHtml(view.callNumber)}</span> right now,</strong> so our call would reach Otto.</p><p><a href="${escapeHtml(view.reachesOtto.href)}">Switch to Ring my phone first before your call</a></p></div>`
      : "";
    // Booked help, not a finished setup (walk 12: "You're set." read as if forwarding was done).
    return page("You’re booked", "Setup call", "You’re booked.", `<div class="publicform"><p class="done">${escapeHtml(when)}</p><p>${call} It takes about 10 minutes.</p>${sent}</div>${heads}${backButton(back ?? "/app")}<p class="authnote">Need a different ${heads ? "number or time" : "time"}? Reply to our email.</p>`);
  }
  const days = new Map<string, FounderSlot[]>();
  for (const slot of view.slots) {
    const label = slotDayLabel(slot.start, view.timeZone);
    days.set(label, [...(days.get(label) ?? []), slot]);
  }
  const zone = view.slots[0] ? zoneLabel(view.slots[0].start, view.timeZone) : "";
  const groups = [...days.entries()].map(([label, slots], index) => `<div class="slotday" role="group" aria-labelledby="day-${index}"><h2 id="day-${index}">${escapeHtml(label)}</h2><div class="slotgrid">${slots.map((slot) => `<button name="start" value="${escapeHtml(slot.start)}">${escapeHtml(slotTimeLabel(slot.start, view.timeZone))}</button>`).join("")}</div></div>`).join("");
  // The number we'd call sends every call to Otto: ask for another one, sent with the time they tap. A disabled first
  // button keeps Enter in the box from booking the first time on the list.
  const error = view.callAt?.error ?? null;
  const callAt = view.reachesOtto
    ? `<button type="submit" disabled hidden></button><div class="callat"><p>Otto answers every call to <span class="nowrap">${escapeHtml(view.reachesOtto.number)}</span> right now, so our call would reach Otto, not you.</p><div class="field"><label for="callat">Another number we can call</label><input id="callat" name="callAt" type="tel" inputmode="tel" autocomplete="tel" maxlength="30" placeholder="e.g. (941) 555-0123" value="${escapeHtml(view.callAt?.typed ?? "")}" aria-describedby="${error ? "callat-error " : ""}callat-hint"${error ? ` aria-invalid="true" autofocus` : ""}>${error ? `<span class="fielderror" id="callat-error">${escapeHtml(error)}</span>` : ""}<span class="hint" id="callat-hint">Or leave it blank and switch to Ring my phone first before the call.</span></div></div>`
    : "";
  // A taken time is said on load, so the box takes focus: screen readers skip an alert that is already there. A bad
  // number is said at the top too, and the box itself takes focus.
  const top = view.taken
    ? `<div class="formerror" role="alert" tabindex="-1" autofocus><p>That time just got taken. Pick another.</p></div>`
    : error ? `<div class="formerror" role="alert"><p><a href="#callat">${escapeHtml(error)}</a></p></div>` : "";
  return page(
    "Book a setup call",
    "Setup call",
    "Book a 10-minute call with our team.",
    `${top}${zone ? `<p class="zone">Times are in your time zone (${escapeHtml(zone)}).</p>` : ""}<form class="publicform" method="post" action="/book-setup"><input type="hidden" name="t" value="${escapeHtml(view.token)}">${callAt}${groups}</form>`,
    `<p>Our team will call and turn on call forwarding for ${escapeHtml(view.businessName)}.</p>`,
  );
}

export interface FounderCalendarsView {
  accounts: FounderAccount[];
  /** Admin session CSRF, or the signed connect link standing in for it. */
  auth: { csrf: string } | { k: string };
  connectHref: string;
  windows: string;
  timeZone: string;
  preview: FounderSlot[] | null;
  /** Which account couldn't be read, when that's why there's no preview. */
  readError?: string | null | undefined;
  /** How many open times each account leaves on its own; 0 means that calendar blocks every booking. */
  perAccount?: Record<string, number> | undefined;
  notice?: string | undefined;
  error?: string | undefined;
  /** The admin header's nav (only shown with an admin session; a signed link gets the bare header). */
  chrome?: AdminChrome | undefined;
}

/** /admin/founder-calendars: Brock's Google accounts for setup calls, which one takes bookings, and his windows. */
export function renderFounderCalendars(view: FounderCalendarsView): string {
  const hidden = "csrf" in view.auth
    ? `<input type="hidden" name="csrf" value="${escapeHtml(view.auth.csrf)}">`
    : `<input type="hidden" name="k" value="${escapeHtml(view.auth.k)}">`;
  const rows = view.accounts.length === 0
    ? `<tr><td colspan="3">No Google account connected yet. Owners who need setup help get an email asking them to reply with a good time.</td></tr>`
    : view.accounts.map((account) => {
      const checks = account.calendarsSource === "primary" ? "Main calendar only" : `${account.calendars.length} calendar${account.calendars.length === 1 ? "" : "s"} (main and ones you own or show)`;
      const book = account.bookHere
        ? `<span class="pill">Takes bookings</span>`
        : `<form method="post" action="/admin/founder-calendars/book-here">${hidden}<input type="hidden" name="account" value="${escapeHtml(account.id)}"><button>Book here</button></form>`;
      return `<tr><td>${escapeHtml(account.email ? maskEmail(account.email) : "Google account")}<br><span class="small">Busy times from: ${escapeHtml(checks)}</span>${view.perAccount?.[account.id] === 0 ? `<br><span class="small"><strong>This calendar is busy across all your booking hours, so it blocks every booking.</strong></span>` : ""}</td><td>${book}</td><td><form method="post" action="/admin/founder-calendars/disconnect">${hidden}<input type="hidden" name="account" value="${escapeHtml(account.id)}"><button class="dangerbutton">Disconnect</button></form></td></tr>`;
    }).join("");
  const preview = view.preview === null
    ? `<p class="small">${escapeHtml(view.readError ?? "Couldn't read the calendars just now.")}</p>`
    : view.preview.length === 0
      ? `<p class="small">${view.accounts.length === 0 ? "Connect a calendar to see open times." : "Nothing open in the next five business days."}</p>`
      : `<ul>${view.preview.slice(0, 9).map((slot) => `<li>${escapeHtml(slotFullLabel(slot.start, view.timeZone))}</li>`).join("")}</ul>`;
  return adminPage({ title: "Founder calendars", heading: "Founder calendars", sub: "Setup calls with Brock", current: "founder", nav: "csrf" in view.auth, chrome: view.chrome, body: `${view.notice ? `<p class="notice" role="status">${escapeHtml(view.notice)}</p>` : ""}${view.error ? `<p class="alert" role="alert">${escapeHtml(view.error)}</p>` : ""}<section><h2>Google accounts</h2><p>Owners can only book times that are free on every account here. Calls go on the account marked "Takes bookings", with no guests, so no email address is shared.</p><div class="tablewrap mid"><table class="stack"><thead><tr><th scope="col">Account</th><th scope="col">Bookings</th><th scope="col"><span class="vh">Disconnect</span></th></tr></thead><tbody>${rows}</tbody></table></div><p><a class="button" href="${escapeHtml(view.connectHref)}">Connect a Google account</a></p></section><section><h2>When owners can book</h2><p>${escapeHtml(view.windows)} (${escapeHtml(view.timeZone)}). 10-minute calls, at least 1 hour out, 5 minutes clear of anything on your calendars, about three choices a day over the next five business days. Change with FOUNDER_BOOKING_WINDOWS and FOUNDER_TIMEZONE.</p><h3>Next open times</h3>${preview}</section>` });
}
