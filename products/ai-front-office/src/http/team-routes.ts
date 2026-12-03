import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { formatBrandedEmailBody } from "../adapters/resend.js";
import type { Environment } from "../config/environment.js";
import type { OwnerAccount } from "../domain/models.js";
import { ownerFirstName } from "../domain/founder-booking.js";
import type { Clock, Store } from "../ports.js";
import { EmailNotProvedError, TeamService } from "../application/team-service.js";
import { claimDailyAllowance, returnDailyAllowance } from "../application/daily-allowance.js";
import { renderJoinPage } from "../admin/team.js";
import { PASSWORD_MIN_LENGTH } from "../admin/render.js";
import { createPasswordResetToken, mintOwnerSession, ownerSessionCookie, type OwnerSession } from "../security/owner-auth.js";
import { HttpError, parseForm, readBody, redirect, sendHtml, sendJson } from "./security.js";
import { removeAccountPushDevices } from "../adapters/native-push.js";

interface Context { env: Environment; store: Store; clock: Clock }

export async function joinTeam(request: IncomingMessage, response: ServerResponse, url: URL, context: Context): Promise<void> {
  const teams = new TeamService(context.store, context.clock);
  const form = request.method === "POST" ? parseForm(await readBody(request, 8_000)) : url.searchParams;
  const tenantId = form.get("shop") ?? "";
  const token = form.get("token") ?? "";
  const invitation = await teams.invitation(tenantId, token);
  if (!invitation) throw new HttpError(410, "This invitation expired or was used. Ask the owner for a new link.");
  if (request.method === "GET") return sendHtml(response, 200, renderJoinPage(tenantId, token, invitation.email, (await context.store.getConfig(tenantId)).businessName));
  const input = z.object({ name: z.string().trim().min(2).max(120), password: z.string().min(PASSWORD_MIN_LENGTH).max(200), consent: z.literal("yes") }).safeParse(Object.fromEntries(form));
  if (!input.success) throw new HttpError(400, `Enter your name, a password of at least ${PASSWORD_MIN_LENGTH} characters, and accept the terms.`);
  const account = await teams.accept(tenantId, token, input.data.name, input.data.password).catch(() => { throw new HttpError(409, "Invitation could not be accepted. Sign in if you already have an account, or ask for a new invitation."); });
  response.setHeader("set-cookie", ownerSessionCookie(mintOwnerSession(account, context.env.SESSION_SIGNING_KEY!, context.clock.now().getTime()), context.env.NODE_ENV === "production"));
  redirect(response, "/app/team");
}

const CONFIRM_FIRST = "Confirm your email first: tap Confirm my email on the Team page.";

/** Invitation emails one shop may send in any 24 hours, counted in the database (restarts and replicas included). */
export const TEAM_INVITES_PER_DAY = 10;

// A scheme (with or without the slashes) or www, an email address, anything shaped like name.tld (two or more
// letters after a dot, in any alphabet), a dotted IP address, or a dotted word with a path.
const LINK_WORD = /\S*(?:https?:|ftp:|:\/\/)\S*|www\.\S*|\S*@\S*|\S*[\p{L}\p{N}]\.\p{L}{2,}\S*|\S*\d{1,3}(?:\.\d{1,3}){3}\S*|\S+\.\S*\/\S*/giu;
// Characters mail apps and browsers read as the dot of a domain: ideographic and half-width full stops, the one-dot leader.
const DOT_LIKE = /[。．｡․﹒]/g;
// "Mr.Rooter", "St.Pete": a title or abbreviation typed without its space is a name, not a web address.
const TITLE_DOT = /(?<![\p{L}\p{N}.])(mr|mrs|ms|dr|st|mt|ft|jr|sr)\.(?=\p{L})/giu;

/**
 * A shop or person name as it may appear in an invitation email (subject and body): no web address, domain, IP
 * address, email address or link of any kind, one line, 60 characters at most. The name is whatever the owner typed
 * at signup, and this email goes to an address they chose, so it must never carry someone's link ("Join WIN A PRIZE
 * at evil.example/claim on Call Otto"). Look-alike letters and dots (full-width "ｅｖｉｌ．ｃｏｍ", "evil。com") are
 * read as what they look like first. When nothing is left, it says "a shop".
 */
export function emailSafeName(name: string, fallback = "a shop"): string {
  const plain = name.normalize("NFKC").replace(DOT_LIKE, ".").replace(/[​-‏⁠﻿­]/g, "").replace(/[\r\n\t]+/g, " ").replace(TITLE_DOT, "$1. ");
  const cleaned = plain.replace(LINK_WORD, " ").replace(/[<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : fallback;
}

/** Who sent the invitation, as the email names them: the owner's first name, or null. */
function inviterFirstName(ownerName: string | null | undefined): string | null {
  return ownerFirstName(emailSafeName(ownerName ?? "", ""));
}

/**
 * The invitation email's subject: who added them and to which shop, so the lock screen says it all.
 * "Dana added you to Gulf Air on Call Otto"; with no owner name, "Join Gulf Air on Call Otto".
 */
export function inviteEmailSubject(shop: string, ownerName?: string | null): string {
  const first = inviterFirstName(ownerName);
  return first ? `${first} added you to ${emailSafeName(shop)} on Call Otto` : `Join ${emailSafeName(shop)} on Call Otto`;
}

/**
 * The invitation email: who and what in one line, the one button ("Join the shop"), how long the link lasts. The
 * preview line under the subject is INVITE_PREHEADER ("See the shop's calls and jobs. The link works for 2 days.").
 */
export function inviteEmailText(shop: string, ownerName: string, link: string): string {
  const first = inviterFirstName(ownerName);
  const who = first ? `${first} added you` : "You're invited";
  return `${who} to ${emailSafeName(shop)} on Call Otto, so you can see the shop's calls and jobs.\n\nJoin the shop: ${link}\n\nThe link works once, for 2 days. If you weren't expecting this, ignore this email.`;
}

/** The outbox key for one invitation's email: a hash of the token, never any of the token itself. */
export function inviteEmailKey(tenantId: string, token: string): string {
  return `team-invite:${tenantId}:${createHash("sha256").update(`team-invite-email:${token}`).digest("hex").slice(0, 32)}`;
}

function inviteLink(context: Context, account: OwnerAccount, token: string): string {
  return `${context.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/join?shop=${encodeURIComponent(account.tenantId)}&token=${encodeURIComponent(token)}`;
}

/**
 * The Team screen's JSON (/api/app/team...): who is in the shop, the viewer's calendar and rotation, invites.
 * Hours live in one place: the owner's are Settings › Hours (the shop's appointment hours), so the owner's
 * rotation row carries none. A teammate has no Settings, so their own hours stay here.
 * readJson: the owner API's body reader (JSON plus the CSRF header).
 */
export async function teamApi(request: IncomingMessage, response: ServerResponse, url: URL, context: Context, account: OwnerAccount, session: OwnerSession, readJson: (limit: number) => Promise<unknown>): Promise<void> {
  const { store } = context;
  const teams = new TeamService(store, context.clock);
  const member = account.role === "member";
  const calendarKey = member ? `refresh_token:${account.id}` : "refresh_token";
  const method = request.method ?? "GET";
  if (method === "GET" && url.pathname === "/api/app/team") {
    const config = await store.getConfig(account.tenantId);
    const own = config.schedulingCalendars?.find((calendar) => calendar.accountId === account.id);
    const people = member ? [] : await store.listTeamAccounts(account.tenantId);
    return sendJson(response, 200, {
      csrf: session.csrf,
      role: member ? "member" : "owner",
      emailConfirmed: Boolean(account.emailVerifiedAt),
      emailEnabled: Boolean(context.env.RESEND_API_KEY && context.env.RESEND_FROM_EMAIL),
      calendarConnected: Boolean(await store.getIntegrationSecret(account.tenantId, "google", calendarKey)),
      // The owner is in the rotation by default (the shop's own calendar) until they say otherwise.
      inRotation: own ? own.enabled : !member,
      hours: member ? (own?.hours ?? config.bookableHours) : null,
      timezone: config.timezone,
      // email: the Team page shows it for someone with no name on file (walk 11-30: "Shop owner (you)", avatar "S").
      people: people.map((person) => ({ id: person.id, name: person.displayName, email: person.email, role: person.role === "member" ? "member" : "owner", active: person.status !== "suspended", you: person.id === account.id })),
      // Invitations not yet accepted, so the owner sees who was asked (walk 11-30).
      invites: member ? [] : await teams.pendingInvites(account.tenantId),
    });
  }
  if (method !== "POST") throw new HttpError(404, "Not found");
  if (url.pathname === "/api/app/team/rotation") {
    const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
    const input = z.object({ enabled: z.boolean(), start: time.optional(), end: time.optional(), weekends: z.boolean().optional() }).safeParse(await readJson(2_000));
    if (!input.success) throw new HttpError(400, "That didn’t save. Please try again.");
    const config = await store.getConfig(account.tenantId);
    const own = config.schedulingCalendars?.find((calendar) => calendar.accountId === account.id);
    let hours = config.bookableHours;
    if (member) {
      const current = own?.hours ?? config.bookableHours;
      hours = { ...current, weekdayStart: input.data.start ?? current.weekdayStart, weekdayEnd: input.data.end ?? current.weekdayEnd, weekends: input.data.weekends ?? current.weekends };
      if (hours.weekdayStart >= hours.weekdayEnd) throw new HttpError(400, "Pick a start time before the finish time.");
    }
    if (input.data.enabled && !await store.getIntegrationSecret(account.tenantId, "google", calendarKey)) throw new HttpError(409, "Connect your Google Calendar first.");
    if (!input.data.enabled) {
      // Otto can't book a job onto nobody's calendar: someone else must still be taking them.
      const accounts = await store.listTeamAccounts(account.tenantId);
      const others = (config.schedulingCalendars ?? []).filter((calendar) => calendar.accountId !== account.id && calendar.enabled
        && accounts.some((person) => person.id === calendar.accountId && person.status !== "suspended"));
      if (!others.length) throw new HttpError(409, "Someone has to take booked jobs. Invite a teammate first.");
    }
    await teams.availability(account, input.data.enabled, hours);
    return sendJson(response, 200, { saved: true });
  }
  if (member) throw new HttpError(403, "Only the owner can manage teammates");
  if (url.pathname === "/api/app/team/invite") {
    const body = await readJson(2_000) as { email?: unknown };
    const email = z.string().trim().toLowerCase().email().max(254).safeParse(body?.email);
    if (!email.success) throw new HttpError(400, "Enter their email, like name@yourshop.com.");
    // A cap that survives restarts and replicas: one shop can't use invitations to send mail in bulk.
    if (!await claimDailyAllowance(store, context.clock, account.tenantId, "team-invite", TEAM_INVITES_PER_DAY)) throw new HttpError(429, "That’s a lot of invitations for one day. Try again tomorrow.");
    const token = await teams.invite(account, email.data).catch(async (error: unknown) => {
      // A refused invitation sent nothing, so it does not use up one of the day's ten.
      await returnDailyAllowance(store, account.tenantId, "team-invite");
      if (error instanceof EmailNotProvedError) throw new HttpError(403, CONFIRM_FIRST);
      throw new HttpError(409, "That email already has an account, or the team is full.");
    });
    const link = inviteLink(context, account, token);
    // Walk 11-30: the invite goes by email too (when email is on), and the link stays for Copy link.
    let emailed = false;
    if (context.env.RESEND_API_KEY && context.env.RESEND_FROM_EMAIL) {
      const shop = (await store.getConfig(account.tenantId)).businessName;
      const now = context.clock.now().toISOString();
      emailed = await store.enqueueNotification({
        id: randomUUID(), tenantId: account.tenantId, callId: null, channel: "email", destinationRef: `email:${email.data}`,
        body: formatBrandedEmailBody("team_invite", inviteEmailSubject(shop, account.displayName), inviteEmailText(shop, account.displayName, link), { baseUrl: context.env.PUBLIC_BASE_URL, shop: emailSafeName(shop) }),
        priority: "high", state: "pending", attempts: 0, nextAttemptAt: now,
        idempotencyKey: inviteEmailKey(account.tenantId, token), providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
      });
      if (emailed) await teams.markEmailed(account.tenantId, email.data);
    }
    return sendJson(response, 200, { inviteUrl: link, email: email.data, emailed, invites: await teams.pendingInvites(account.tenantId) });
  }
  // "Cancel" on a waiting invitation. "Resend" is the invite route above again, so every limit on sending counts it.
  if (url.pathname === "/api/app/team/invite/cancel") {
    const body = await readJson(2_000) as { email?: unknown };
    const email = z.string().trim().toLowerCase().email().max(254).safeParse(body?.email);
    if (!email.success || !await teams.cancelInvite(account.tenantId, email.data)) throw new HttpError(404, "That invitation is already gone.");
    return sendJson(response, 200, { cancelled: true, invites: await teams.pendingInvites(account.tenantId) });
  }
  if (url.pathname === "/api/app/team/remove") {
    const body = await readJson(2_000) as { accountId?: unknown };
    const target = typeof body?.accountId === "string" ? await store.getOwnerAccountById(body.accountId) : null;
    if (!target || target.tenantId !== account.tenantId || target.role !== "member") throw new HttpError(404, "Teammate not found");
    await store.updateOwnerAccountStatus(target.id, "suspended", context.clock.now().toISOString());
    await store.deleteIntegrationSecret(account.tenantId, "google", `refresh_token:${target.id}`);
    // Their phones stop getting the shop's alerts now (app and browser), not only when they next open the app.
    await removeAccountPushDevices(store, account.tenantId, target.id);
    return sendJson(response, 200, { removed: true });
  }
  /**
   * "Confirm my email": the owner signed up with a password, which proves nothing about the address. The email
   * carries a one-time link (/app/confirm-email); opening it signed in proves the address and changes nothing else.
   */
  if (url.pathname === "/api/app/team/confirm-email") {
    await readJson(200);
    if (account.emailVerifiedAt) return sendJson(response, 200, { sent: false, confirmed: true });
    if (!context.env.RESEND_API_KEY || !context.env.RESEND_FROM_EMAIL) throw new HttpError(503, "Email isn’t switched on yet. Please try again later.");
    await queueEmailConfirmation(store, context.env, context.clock, account);
    return sendJson(response, 200, { sent: true });
  }
  throw new HttpError(404, "Not found");
}

/**
 * The "Confirm your Call Otto email" message: a one-time /app/confirm-email link, 30 minutes. Opening it signed in as
 * this account proves the address and changes nothing else (the Team page's button, and a creator's password sign-up).
 */
export async function queueEmailConfirmation(store: Store, env: Pick<Environment, "PUBLIC_BASE_URL">, clock: Clock, account: OwnerAccount): Promise<void> {
  const { token, tokenHash } = createPasswordResetToken();
  const now = clock.now();
  await store.createPasswordReset(account.id, tokenHash, new Date(now.getTime() + 30 * 60_000).toISOString());
  const link = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/confirm-email?token=${encodeURIComponent(token)}`;
  await store.enqueueNotification({
    id: randomUUID(), tenantId: account.tenantId, callId: null, channel: "email", destinationRef: `email:${account.email}`,
    body: formatBrandedEmailBody("confirm_email", "Confirm your Call Otto email", `Tap this link within 30 minutes to confirm your email:\n\n${link}\n\nIf you didn't ask for this, ignore this email.`, { baseUrl: env.PUBLIC_BASE_URL }),
    priority: "high", state: "pending", attempts: 0, nextAttemptAt: now.toISOString(),
    idempotencyKey: `email-confirm:${tokenHash}`, providerReceipt: null, lastError: null, createdAt: now.toISOString(), sentAt: null,
  });
}
