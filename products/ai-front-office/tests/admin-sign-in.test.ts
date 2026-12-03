import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";

/**
 * Founder admin sign-in by emailed link (ADMIN_SIGN_IN_EMAIL): one link per request, only ever to that address,
 * single use, 15 minutes, a tap on a confirm page, and the same admin session a token sign-in makes. Off (no button,
 * no routes) unless the address and outgoing email are both set. The token is never emailed.
 */

const ADMIN = "admin-token-abcdefghijklmnopqrstuvwxyz";
const ADMIN_EMAIL = "founder@callotto.example";
const BASE = "http://127.0.0.1:8787";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

interface Harness {
  baseUrl: string;
  store: InMemoryStore;
  logs: Array<Record<string, unknown>>;
  advance(ms: number): void;
}

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  let nowMs = Date.parse("2026-12-03T15:00:00.000Z");
  const logs: Array<Record<string, unknown>> = [];
  server = createServer(createRequestHandler({
    env: demoEnvironment({
      ADMIN_TOKEN: ADMIN,
      TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz",
      PUBLIC_BASE_URL: BASE,
      RESEND_API_KEY: "re_synthetic_key",
      RESEND_FROM_EMAIL: "hello@callotto.example",
      ADMIN_SIGN_IN_EMAIL: ADMIN_EMAIL,
      ...env,
    }),
    store, calendar: new InMemoryCalendar(), clock: { now: () => new Date(nowMs) }, integrations: {}, logger: (entry) => { logs.push(entry); },
  }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, store, logs, advance: (ms) => { nowMs += ms; } };
}

const cookieOf = (response: Response, name: string): string | null => {
  const found = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  return found ? found.split(";")[0]! : null;
};

/** Every admin sign-in link queued in the email outbox. */
function queuedLinks(h: Harness): Array<{ to: string; token: string; url: string; body: string; tenantId: string }> {
  return [...h.store.notifications.values()]
    .filter((item) => item.idempotencyKey.startsWith("admin-sign-in-link:"))
    .map((item) => ({ to: item.destinationRef, token: /\/admin\/login\/link\?token=([A-Za-z0-9_-]+)/.exec(item.body)![1]!, url: /(http\S+\/admin\/login\/link\?\S+)/.exec(item.body)![1]!, body: item.body, tenantId: item.tenantId }));
}

const askForLink = (h: Harness, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${h.baseUrl}/admin/login/email`, { method: "POST", redirect: "manual", headers: { ...FORM, ...headers }, body: "" });

/** Opens the emailed link (the confirm page) and returns the cookie that ties the tap to this browser. */
async function openLink(h: Harness, token: string): Promise<{ page: string; bind: string }> {
  const opened = await fetch(`${h.baseUrl}/admin/login/link?token=${token}`);
  expect(opened.status).toBe(200);
  return { page: await opened.text(), bind: cookieOf(opened, "afo_admin_sign_in_link")! };
}

const tap = (h: Harness, token: string, cookie?: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${h.baseUrl}/admin/login/link`, { method: "POST", redirect: "manual", headers: { ...FORM, ...(cookie ? { cookie } : {}), ...headers }, body: new URLSearchParams({ token }) });

async function signInByLink(h: Harness): Promise<string> {
  expect((await askForLink(h)).status).toBe(200);
  const link = queuedLinks(h).at(-1)!;
  const { bind } = await openLink(h, link.token);
  const done = await tap(h, link.token, bind);
  expect(done.status).toBe(303);
  return cookieOf(done, "afo_admin")!;
}

describe("admin sign-in by emailed link", () => {
  it("is off when ADMIN_SIGN_IN_EMAIL is unset or empty: no button, no routes, token sign-in as before", async () => {
    for (const env of [{ ADMIN_SIGN_IN_EMAIL: "" }, { ADMIN_SIGN_IN_EMAIL: ADMIN_EMAIL, RESEND_API_KEY: "", RESEND_FROM_EMAIL: "" }]) {
      const h = await harness(env);
      const login = await fetch(`${h.baseUrl}/admin`);
      expect(login.status).toBe(401);
      const page = await login.text();
      expect(page).toContain('name="token"');
      expect(page).not.toContain("Email me a sign-in link");
      expect(page).not.toContain("/admin/login/email");
      // The routes answer like any other admin path without a session: the sign-in page, and nothing is made.
      const asked = await askForLink(h);
      expect(asked.status).toBe(401);
      expect(await asked.text()).not.toContain("a link is on its way");
      expect((await fetch(`${h.baseUrl}/admin/login/link?token=${"a".repeat(43)}`)).status).toBe(401);
      const tapped = await tap(h, "a".repeat(43));
      expect(tapped.status).toBe(401);
      expect(cookieOf(tapped, "afo_admin")).toBeNull();
      expect(h.store.notifications.size).toBe(0);
      expect(h.store.signInLinks.size).toBe(0);
      const token = await fetch(`${h.baseUrl}/admin/login`, { method: "POST", redirect: "manual", headers: FORM, body: new URLSearchParams({ token: ADMIN }) });
      expect(token.status).toBe(303);
      expect(cookieOf(token, "afo_admin")).toMatch(/^afo_admin=v1\./);
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("shows the button under the token box and sends one link per request, only to the configured address", async () => {
    const h = await harness();
    const page = await (await fetch(`${h.baseUrl}/admin`)).text();
    expect(page).toContain('<form method="post" action="/admin/login"><label for="admin-token">Admin token</label><input id="admin-token" name="token" type="password"');
    expect(page.indexOf('action="/admin/login/email"')).toBeGreaterThan(page.indexOf('name="token"'));
    expect(page).toContain("<button class=\"quiet\">Email me a sign-in link</button>");
    // Nothing to type: the form has no input at all.
    expect(/<form method="post" action="\/admin\/login\/email">(.*?)<\/form>/.exec(page)![1]).not.toContain("<input");

    // Whatever is posted, the link goes to ADMIN_SIGN_IN_EMAIL and nowhere else.
    const asked = await fetch(`${h.baseUrl}/admin/login/email`, { method: "POST", headers: FORM, body: new URLSearchParams({ email: "attacker@evil.example", to: "attacker@evil.example" }) });
    expect(asked.status).toBe(200);
    const sent = await asked.text();
    expect(sent).toContain("If email sign-in is set up, a link is on its way.");
    expect(sent).not.toContain(ADMIN_EMAIL);
    const links = queuedLinks(h);
    expect(links).toHaveLength(1);
    expect(links[0]!.to).toBe(`email:${ADMIN_EMAIL}`);
    expect(links[0]!.url).toBe(`${BASE}/admin/login/link?token=${links[0]!.token}`);
    expect([...h.store.notifications.values()].every((item) => item.channel === "email")).toBe(true);
    // The master token is never emailed, and the link is stored hashed (the token itself is nowhere in the store).
    expect(links[0]!.body).not.toContain(ADMIN);
    expect(links[0]!.body).toContain("It works once, for 15 minutes");
    expect(h.store.signInLinks.size).toBe(1);
    expect([...h.store.signInLinks.keys()][0]).toMatch(/^[0-9a-f]{64}$/);
    expect([...h.store.signInLinks.keys()]).not.toContain(links[0]!.token);
    expect(JSON.stringify(h.logs)).not.toContain(links[0]!.token);
    expect(JSON.stringify(h.logs)).not.toContain(ADMIN_EMAIL);

    await askForLink(h);
    expect(queuedLinks(h)).toHaveLength(2);
    expect(new Set(queuedLinks(h).map((link) => link.token)).size).toBe(2);
  });

  it("signs in only after the tap on the confirm page, from the browser that opened the link", async () => {
    const h = await harness();
    await askForLink(h);
    const { token } = queuedLinks(h)[0]!;
    // Opening the link (a mail scanner does too) shows a button and uses nothing up, however often.
    const first = await fetch(`${h.baseUrl}/admin/login/link?token=${token}`);
    expect(cookieOf(first, "afo_admin")).toBeNull();
    const setCookie = first.headers.getSetCookie().find((cookie) => cookie.startsWith("afo_admin_sign_in_link="))!;
    for (const part of ["Path=/admin/login/link", "HttpOnly", "SameSite=Lax", "Max-Age=900"]) expect(setCookie).toContain(part);
    const { page, bind } = await openLink(h, token);
    expect(page).toContain('<form method="post" action="/admin/login/link"><input type="hidden" name="token"');
    expect(page).toContain("<button>Sign me in</button>");
    // A tap without that browser's cookie (another site posting the link) is refused and leaves the link unused.
    const stranger = await tap(h, token);
    expect(stranger.status).toBe(400);
    expect(cookieOf(stranger, "afo_admin")).toBeNull();
    expect(await stranger.text()).toContain("Open the link from your email again");
    expect((await tap(h, token, "afo_admin_sign_in_link=forged")).status).toBe(400);
    expect((await tap(h, token, bind, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    const done = await tap(h, token, bind);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/admin");
    expect(cookieOf(done, "afo_admin")).toMatch(/^afo_admin=v1\./);
    expect(h.logs.some((entry) => entry.event === "admin_signed_in" && entry.method === "email_link")).toBe(true);
  });

  it("works once", async () => {
    const h = await harness();
    await askForLink(h);
    const { token } = queuedLinks(h)[0]!;
    const { bind } = await openLink(h, token);
    expect((await tap(h, token, bind)).status).toBe(303);
    const again = await tap(h, token, bind);
    expect(again.status).toBe(400);
    expect(cookieOf(again, "afo_admin")).toBeNull();
    expect(await again.text()).toContain("That link expired or was already used. Send a new one.");
    // Opening it again and tapping doesn't bring it back.
    const reopened = await openLink(h, token);
    expect((await tap(h, token, reopened.bind)).status).toBe(400);
  });

  it("expires after 15 minutes", async () => {
    const h = await harness();
    await askForLink(h);
    await askForLink(h, { "x-forwarded-for": "10.9.0.2" });
    const [early, late] = queuedLinks(h);
    const earlyOpen = await openLink(h, early!.token);
    const lateOpen = await openLink(h, late!.token);
    h.advance(15 * 60_000 - 1_000);
    expect((await tap(h, early!.token, earlyOpen.bind)).status).toBe(303);
    h.advance(1_000);
    const expired = await tap(h, late!.token, lateOpen.bind);
    expect(expired.status).toBe(400);
    expect(cookieOf(expired, "afo_admin")).toBeNull();
    expect(await expired.text()).toContain("That link expired or was already used. Send a new one.");
  });

  it("refuses broken links, and a link made by the other door", async () => {
    const h = await harness();
    const broken = await fetch(`${h.baseUrl}/admin/login/link?token=nope`);
    expect(broken.status).toBe(400);
    expect(await broken.text()).toContain("That link doesn’t work. Send a new one.");
    // An owner sign-in link for the same address (anyone can ask for one) never opens /admin.
    expect((await fetch(`${h.baseUrl}/login/email`, { method: "POST", headers: FORM, body: new URLSearchParams({ email: ADMIN_EMAIL }) })).status).toBe(200);
    const ownerToken = /\/login\/link\?token=([A-Za-z0-9_-]+)/.exec([...h.store.notifications.values()].find((item) => item.idempotencyKey.startsWith("sign-in-link:"))!.body)![1]!;
    const viaAdmin = await openLink(h, ownerToken);
    const refused = await tap(h, ownerToken, viaAdmin.bind);
    expect(refused.status).toBe(400);
    expect(cookieOf(refused, "afo_admin")).toBeNull();
    // And an admin link never signs anyone in to the owner app.
    await askForLink(h);
    const adminToken = queuedLinks(h)[0]!.token;
    const ownerOpen = await fetch(`${h.baseUrl}/login/link?token=${adminToken}`);
    const ownerTap = await fetch(`${h.baseUrl}/login/link`, { method: "POST", redirect: "manual", headers: { ...FORM, cookie: cookieOf(ownerOpen, "afo_sign_in_link")! }, body: new URLSearchParams({ token: adminToken }) });
    expect(ownerTap.status).toBe(400);
    expect(ownerTap.headers.getSetCookie().some((cookie) => cookie.startsWith("afo_owner") && !cookie.includes("Max-Age=0"))).toBe(false);
    // The admin link itself is still good.
    const { bind } = await openLink(h, adminToken);
    expect((await tap(h, adminToken, bind)).status).toBe(303);
  });

  it("is rate limited per address and for everyone together, with the same page either way", async () => {
    const h = await harness();
    // One address: three links in 15 minutes, then 429.
    for (let attempt = 0; attempt < 3; attempt += 1) expect((await askForLink(h, { "x-forwarded-for": "10.1.1.1" })).status).toBe(200);
    expect((await askForLink(h, { "x-forwarded-for": "10.1.1.1" })).status).toBe(429);
    expect(queuedLinks(h)).toHaveLength(3);
    // Everyone together: five links in 15 minutes. Past that the page is the same and nothing more is sent.
    const pages: string[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await askForLink(h, { "x-forwarded-for": `10.2.${attempt}.1` });
      expect(response.status).toBe(200);
      pages.push(await response.text());
    }
    expect(queuedLinks(h)).toHaveLength(5);
    expect(new Set(pages).size).toBe(1);
    expect(pages[0]).toContain("If email sign-in is set up, a link is on its way.");
    // Another site can't make the button send (login CSRF, and mail the inbox didn't ask for).
    expect((await askForLink(h, { "x-forwarded-for": "10.3.0.1", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(queuedLinks(h)).toHaveLength(5);
  });

  it("makes the same admin session as a token sign-in: same cookie, admin auth and CSRF both pass", async () => {
    const h = await harness();
    await askForLink(h);
    const { token } = queuedLinks(h)[0]!;
    const { bind } = await openLink(h, token);
    const byLink = await tap(h, token, bind);
    const byToken = await fetch(`${h.baseUrl}/admin/login`, { method: "POST", redirect: "manual", headers: FORM, body: new URLSearchParams({ token: ADMIN }) });
    const attributes = (response: Response): string => response.headers.getSetCookie().find((cookie) => cookie.startsWith("afo_admin="))!.split(";").slice(1).join(";");
    expect(attributes(byLink)).toBe(attributes(byToken));
    expect(attributes(byLink)).toBe(" Path=/admin; HttpOnly; SameSite=Strict; Max-Age=28800");
    // The tap also clears the cookie that tied it to this browser.
    expect(byLink.headers.getSetCookie().some((cookie) => cookie.startsWith("afo_admin_sign_in_link=;") && cookie.includes("Max-Age=0"))).toBe(true);

    const cookie = cookieOf(byLink, "afo_admin")!;
    const dashboard = await fetch(`${h.baseUrl}/admin`, { headers: { cookie } });
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain("Recent calls");
    const simulator = await (await fetch(`${h.baseUrl}/admin/simulator`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(simulator)![1]!;
    expect(csrf).not.toBe("bearer-auth");
    const run = (fields: Record<string, string>): Promise<Response> => fetch(`${h.baseUrl}/admin/simulator`, { method: "POST", headers: { ...FORM, cookie }, body: new URLSearchParams({ scenario: "all", ...fields }) });
    expect((await run({})).status).toBe(403);
    expect((await run({ csrf: "forged" })).status).toBe(403);
    expect((await run({ csrf })).status).toBe(200);
  });

  it("leaves token sign-in unchanged", async () => {
    const h = await harness();
    const wrong = await fetch(`${h.baseUrl}/admin/login`, { method: "POST", redirect: "manual", headers: FORM, body: new URLSearchParams({ token: "not-the-admin-token-at-all-000000" }) });
    expect(wrong.status).toBe(401);
    expect(cookieOf(wrong, "afo_admin")).toBeNull();
    expect(await wrong.text()).toContain("Invalid admin token.");
    const right = await fetch(`${h.baseUrl}/admin/login`, { method: "POST", redirect: "manual", headers: FORM, body: new URLSearchParams({ token: ADMIN }) });
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe("/admin");
    const cookie = cookieOf(right, "afo_admin")!;
    expect((await fetch(`${h.baseUrl}/admin/config`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${h.baseUrl}/admin/config`, { headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(200);
    // Signing in with the token sends no email.
    expect(h.store.notifications.size).toBe(0);
    // A link sign-in works next to it.
    expect(await signInByLink(h)).toMatch(/^afo_admin=v1\./);
  });
});
