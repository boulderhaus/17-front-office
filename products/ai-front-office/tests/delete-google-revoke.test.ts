import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createRequestHandler } from "../src/http/app.js";

// Deleting a shop also hands the owner's Google Calendar grant (and each teammate's) back to Google. Every Google
// call goes to a fake fetcher. A revoke that fails is logged and never holds up the deletion.
// PostHog: no person delete here. Deleting a person needs a personal API key and a project id; the server only has
// the write-only project key (POSTHOG_KEY), so the Google revoke is all this does.

const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

interface Call { url: string; method: string | undefined; contentType: string | null; token: string | null }

async function shop(revoke: (call: Call) => Response | Promise<Response>) {
  const store = new InMemoryStore();
  const calls: Call[] = [];
  const logs: Record<string, unknown>[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== REVOKE_URL) throw new Error(`Unexpected outbound request to ${url}`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const call = { url, method: init?.method, contentType: new Headers(init?.headers).get("content-type"), token: new URLSearchParams(String(init?.body)).get("token") };
    calls.push(call);
    return revoke(call);
  }) as typeof fetch;
  server = createServer(createRequestHandler({
    env: demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787" }),
    store, calendar: new InMemoryCalendar(), clock: { now: () => new Date() }, integrations: {}, fetcher, logger: (entry) => { logs.push(entry); },
  }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const signup = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phone: "5555550123", businessName: "Synthetic Air", email: "gone@synthetic.example", password: "long-password-for-tests", consent: "yes" }) });
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  const account = (await store.getOwnerAccountByEmail("gone@synthetic.example"))!;
  // The owner's connection in the stored shape, a teammate's in the older bare-token shape.
  await store.saveIntegrationSecret(account.tenantId, "google", "refresh_token", JSON.stringify({ v: 1, client: "legacy", refreshToken: "owner-refresh-token" }));
  const now = new Date().toISOString();
  const member = { id: randomUUID(), tenantId: account.tenantId, email: "tech@synthetic.example", displayName: "Synthetic Tech", passwordHash: account.passwordHash, status: "active" as const, emailVerifiedAt: now, createdAt: now, updatedAt: now };
  expect(await store.createTeamAccount(member)).toBe(true);
  await store.saveIntegrationSecret(account.tenantId, "google", `refresh_token:${member.id}`, "member-refresh-token");
  const settings = await (await fetch(`${baseUrl}/app/settings`, { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(settings)![1]!;
  const remove = () => fetch(`${baseUrl}/app/account/delete`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, confirm: "DELETE", password: "long-password-for-tests" }) });
  return { store, calls, logs, remove, account };
}

describe("account delete revokes the Google grants", () => {
  it("calls Google revoke for the owner's and each teammate's token; the shop is deleted", async () => {
    const made = await shop(() => new Response("{}", { status: 200 }));
    const deleted = await made.remove();
    expect(deleted.status).toBe(303);
    expect(made.calls.map((call) => call.token).sort()).toEqual(["member-refresh-token", "owner-refresh-token"]);
    for (const call of made.calls) expect(call).toMatchObject({ url: REVOKE_URL, method: "POST", contentType: "application/x-www-form-urlencoded" });
    expect(await made.store.getOwnerAccountByEmail("gone@synthetic.example")).toBeNull();
    // Never a token in the logs.
    expect(JSON.stringify(made.logs)).not.toContain("refresh-token");
  });

  it("failures (a Google error, a thrown request) are logged and never block the deletion", async () => {
    let count = 0;
    const made = await shop(() => { count += 1; if (count === 1) return new Response("{}", { status: 503 }); throw new Error("network down"); });
    const deleted = await made.remove();
    expect(deleted.status).toBe(303);
    expect(made.calls).toHaveLength(2);
    expect(made.logs.filter((entry) => entry.event === "google_revoke_failed")).toHaveLength(2);
    expect(JSON.stringify(made.logs)).not.toContain("refresh-token");
    expect(await made.store.getOwnerAccountByEmail("gone@synthetic.example")).toBeNull();
  });

  it("any other 400 from Google is a logged failure, not 'already revoked'", async () => {
    const made = await shop(() => new Response(JSON.stringify({ error: "invalid_request" }), { status: 400 }));
    expect((await made.remove()).status).toBe(303);
    expect(made.logs.filter((entry) => entry.event === "google_revoke_failed")).toHaveLength(2);
    expect(made.logs.filter((entry) => entry.event === "google_revoked")).toHaveLength(0);
  });

  it("a grant Google already dropped (400 invalid_token) is not a failure; a shop that never connected makes no call", async () => {
    const dropped = await shop(() => new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 }));
    expect((await dropped.remove()).status).toBe(303);
    expect(dropped.logs.filter((entry) => entry.event === "google_revoke_failed")).toHaveLength(0);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const never = await shop(() => new Response("{}", { status: 200 }));
    await never.store.deleteIntegrationSecret(never.account.tenantId, "google", "refresh_token");
    for (const person of await never.store.listTeamAccounts(never.account.tenantId)) await never.store.deleteIntegrationSecret(never.account.tenantId, "google", `refresh_token:${person.id}`);
    expect((await never.remove()).status).toBe(303);
    expect(never.calls).toHaveLength(0);
  });
});
