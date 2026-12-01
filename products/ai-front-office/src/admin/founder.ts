import type { FounderAccount } from "../adapters/founder-calendar.js";
import { maskEmail, slotDayLabel, slotFullLabel, slotTimeLabel, zoneLabel, type FounderSlot } from "../domain/founder-booking.js";
import { authPage, escapeHtml, layout } from "./render.js";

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
  | { state: "pick"; token: string; businessName: string; timeZone: string; slots: FounderSlot[]; taken?: boolean }
  | { state: "booked"; slot: FounderSlot; timeZone: string; callNumber: string | null; justBooked: boolean }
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
    const why = view.reason === "nothing_open"
      ? "Our team’s open times are full this week. Reply to our email"
      : view.reason === "unavailable" ? "We couldn’t load our team’s open times just now. Reply to our email" : "Online booking isn’t open yet. Reply to our team’s email";
    return page("Book a setup call", "Setup call", "Reply with a good time.", "", `<p>${why} with a good time and we’ll call you.</p>`);
  }
  if (view.state === "booked") {
    const when = slotFullLabel(view.slot.start, view.timeZone);
    const call = view.callNumber ? `Our team will call you at <span class="nowrap">${escapeHtml(view.callNumber)}</span>.` : "Our team will call you.";
    const sent = view.justBooked ? `<p>We emailed you a calendar invite.</p>` : "";
    return page("You’re set", "Setup call", "You’re set.", `<div class="publicform"><p class="done">${escapeHtml(when)}</p><p>${call} It takes about 10 minutes.</p>${sent}</div>${backButton(back ?? "/app")}<p class="authnote">Need a different time? Reply to our email.</p>`);
  }
  const days = new Map<string, FounderSlot[]>();
  for (const slot of view.slots) {
    const label = slotDayLabel(slot.start, view.timeZone);
    days.set(label, [...(days.get(label) ?? []), slot]);
  }
  const zone = view.slots[0] ? zoneLabel(view.slots[0].start, view.timeZone) : "";
  const groups = [...days.entries()].map(([label, slots], index) => `<div class="slotday" role="group" aria-labelledby="day-${index}"><h2 id="day-${index}">${escapeHtml(label)}</h2><div class="slotgrid">${slots.map((slot) => `<button name="start" value="${escapeHtml(slot.start)}">${escapeHtml(slotTimeLabel(slot.start, view.timeZone))}</button>`).join("")}</div></div>`).join("");
  // A taken time is said on load, so the box takes focus: screen readers skip an alert that is already there.
  return page(
    "Book a setup call",
    "Setup call",
    "Book a 10-minute call with our team.",
    `${view.taken ? `<div class="formerror" role="alert" tabindex="-1" autofocus><p>That time just got taken. Pick another.</p></div>` : ""}${zone ? `<p class="zone">Times are in your time zone (${escapeHtml(zone)}).</p>` : ""}<form class="publicform" method="post" action="/book-setup"><input type="hidden" name="t" value="${escapeHtml(view.token)}">${groups}</form>`,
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
  return layout("Founder calendars", `<header><div><p class="eyebrow">Setup calls with Brock</p><h1>Founder calendars</h1></div><nav>${"csrf" in view.auth ? `<a href="/admin">Admin</a>` : ""}</nav></header><main>${view.notice ? `<section class="status goodbox"><p>${escapeHtml(view.notice)}</p></section>` : ""}${view.error ? `<section class="status badbox"><p>${escapeHtml(view.error)}</p></section>` : ""}<section><h2>Google accounts</h2><p>Owners can only book times that are free on every account here. Calls go on the account marked "Takes bookings", with no guests, so no email address is shared.</p><table><tbody>${rows}</tbody></table><p><a class="button" href="${escapeHtml(view.connectHref)}">Connect a Google account</a></p></section><section><h2>When owners can book</h2><p>${escapeHtml(view.windows)} (${escapeHtml(view.timeZone)}). 10-minute calls, at least 1 hour out, 5 minutes clear of anything on your calendars, about three choices a day over the next five business days. Change with FOUNDER_BOOKING_WINDOWS and FOUNDER_TIMEZONE.</p><h3>Next open times</h3>${preview}</section></main>`);
}
