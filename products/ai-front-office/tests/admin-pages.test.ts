import { describe, expect, it } from "vitest";
import { renderDashboard, renderLogin, renderOwnerAccounts, renderReadiness } from "../src/admin/render.js";
import { renderFounderCalendars } from "../src/admin/founder.js";
import type { ActivationReport } from "../src/application/readiness.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord, OwnerAccount } from "../src/domain/models.js";

/** The founder admin pages: one header and nav, plain-word states, every string escaped. No behaviour lives here. */

const config = { ...createDemoConfig(), businessName: "Synthetic <Air>" };
const blocked: ActivationReport = {
  go: false, mode: "provider_test",
  checks: [{ id: "calendar", label: "Google Calendar connected", status: "block", detail: "Connect Google Calendar before activation." }, { id: "billing", label: "Billing boundary", status: "warn", detail: "Checkout is not configured." }, { id: "services", label: "Service categories configured", status: "pass", detail: "ok" }],
  blocking: [{ id: "calendar", label: "Google Calendar connected", status: "block", detail: "Connect Google Calendar before activation." }],
};
const passing: ActivationReport = { go: true, mode: "live_candidate", checks: [], blocking: [] };

function call(overrides: Partial<CallRecord>): CallRecord {
  const at = "2026-12-03T15:04:00.000Z";
  return {
    id: "11111111-1111-4111-8111-111111111111", tenantId: config.tenantId, providerCallId: "synthetic-1", fromNumber: "+15555550142", fromNumberVerified: true,
    startedAt: at, endedAt: at, durationSeconds: 60,
    fields: { callerName: "Jamie <b>R.</b>", companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat & a <script>", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0 },
    emergency: null, outcome: "pending_confirmation", transcript: null, recordingUrl: null, consentState: "disclosed", billingDisposition: "billable", qualityFlags: [], createdAt: at, updatedAt: at,
    ...overrides,
  };
}

const dashboard = (activation: ActivationReport, calls: CallRecord[] = [], creatorAccess = false): string =>
  renderDashboard({ config, calls, csrf: "csrf-token", activation, integrations: { "Telnyx Voice": true, "Google Calendar": false }, chrome: { creatorAccess } });

describe("founder admin pages", () => {
  it("share one header: brand, Admin, the nav in order, and the current page marked", () => {
    const page = dashboard(blocked, [], true);
    const nav = /<nav class="adminnav" aria-label="Admin">(.*?)<\/nav>/.exec(page)![1]!;
    expect([...nav.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((match) => `${match[2]} ${match[1]}`)).toEqual([
      "Dashboard /admin", "Owner accounts /admin/owners", "Creator access /admin/owners#creator-access", "Configuration /admin/config", "Readiness /admin/readiness",
      "Founder calendars /admin/founder-calendars", "Pilot applications /admin/signups", "Simulator /admin/simulator", "Telnyx setup /admin/prompt", "Sign out /admin/logout",
    ]);
    expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
    expect(nav).toContain('<a href="/admin" aria-current="page">Dashboard</a>');
    // The phone menu holds the same links, behind a button that needs no script.
    expect(page).toMatch(/<details class="adminmenu"><summary>.*?Menu<\/summary><nav aria-label="Admin">/);
    expect(page).toContain('<span class="admintag">Admin</span>');
    expect(page.match(/<h1>/g)).toHaveLength(1);
    expect(page).not.toContain("<script");
    // Creator access is only in the nav while the section exists.
    expect(dashboard(blocked)).not.toContain("Creator access");
    expect(renderReadiness(blocked, config)).toContain('<a href="/admin/readiness" aria-current="page">Readiness</a>');
  });

  it("says NO-GO with each blocker in plain words and a link to its check, or GO", () => {
    const page = dashboard(blocked);
    expect(page).toContain("NO-GO</span>");
    expect(page).toContain("1 thing blocks the first customer");
    expect(page).toContain('<li><a href="/admin/readiness#check-calendar">Google Calendar connected</a>: Connect Google Calendar before activation.</li>');
    expect(page).toContain("Mode: provider test.");
    expect(renderReadiness(blocked, config)).toContain('<tr id="check-calendar">');
    const go = dashboard(passing);
    expect(go).toContain("GO</span>");
    expect(go).not.toContain("NO-GO</span>");
    expect(go).toContain("First-customer activation gate passed");
  });

  it("shows the stat tiles, integrations with what to do, and recent calls in plain words", () => {
    const page = dashboard(blocked, [
      call({}),
      call({ id: "22222222-2222-4222-8222-222222222222", outcome: "booked", emergency: { emergency: true, severity: "life_safety", score: 0.9, evidence: ["gas"], immediateInstruction: null } }),
    ]);
    expect(page).toContain("<dt>Calls captured</dt><dd>2</dd>");
    expect(page).toContain("<dt>Verified bookings</dt><dd>1</dd>");
    expect(page).toContain("<dt>Urgent escalations</dt><dd>1</dd>");
    expect(page).toMatch(/<li class="ready">.*?<span class="name">Telnyx Voice<\/span><span class="state good">Ready<\/span><\/li>/);
    expect(page).toMatch(/<li class="missing">.*?<span class="name">Google Calendar<\/span><span class="state">Missing<\/span><span class="todo"><a href="\/admin\/config">Connect it in Configuration<\/a><\/span><\/li>/);
    expect(page).toContain('<td data-label="Outcome">Waiting on confirmation</td>');
    expect(page).not.toContain("pending_confirmation");
    expect(page).toContain('<span class="badge alarm">Life safety</span>');
    expect(page).toContain('<span class="badge">Not rated yet</span>');
    expect(page).toMatch(/<a href="\/admin\/calls\/11111111-1111-4111-8111-111111111111">\w{3}, Dec 3, \d{1,2}:04 [AP]M<\/a>/);
    // Every string is escaped.
    expect(page).toContain("Jamie &lt;b&gt;R.&lt;/b&gt;");
    expect(page).toContain("No heat &amp; a &lt;script&gt;");
    expect(page).toContain("Synthetic &lt;Air&gt;");
  });

  it("keeps the owner account forms and their field names", () => {
    const account: OwnerAccount = { id: "33333333-3333-4333-8333-333333333333", tenantId: "shop_x", email: "pat@example.test", displayName: "Pat <i>R</i>", passwordHash: "x", status: "pending_activation", createdAt: "2026-12-01T15:00:00.000Z", updatedAt: "2026-12-01T15:00:00.000Z" } as OwnerAccount;
    const page = renderOwnerAccounts([account], "csrf-token");
    expect(page).toContain('<form method="post" action="/admin/owners/33333333-3333-4333-8333-333333333333/reset-link"><input type="hidden" name="csrf" value="csrf-token">');
    expect(page).toContain('<form method="post" action="/admin/owners/33333333-3333-4333-8333-333333333333/status"><input type="hidden" name="csrf" value="csrf-token">');
    for (const name of ['<select name="status">', '<option value="pending_activation" selected>', '<option value="active" >', '<option value="suspended" >', '<input name="inboundNumber" type="tel"', '<input name="assistantId"']) expect(page).toContain(name);
    expect(page).toContain("Pending activation</span>");
    expect(page).toContain("Pat &lt;i&gt;R&lt;/i&gt;");
    expect(page).not.toContain('id="creator-access"');
  });

  it("the sign-in card has the labelled token box, and the email-link button only when it is set up", () => {
    const plain = renderLogin();
    expect(plain).toContain('<label for="admin-token">Admin token</label><input id="admin-token" name="token" type="password" autocomplete="current-password" required>');
    expect(plain).not.toContain("Email me a sign-in link");
    expect(renderLogin("", { emailLink: true })).toContain('<form method="post" action="/admin/login/email"><button class="quiet">Email me a sign-in link</button>');
    const wrong = renderLogin("Invalid <token>.");
    expect(wrong).toContain('<p class="alert" role="alert" id="admin-login-error">Invalid &lt;token&gt;.</p>');
    expect(wrong).toContain('aria-invalid="true" aria-describedby="admin-login-error"');
    // A link that expired is not a wrong token.
    expect(renderLogin("That link expired.", { emailLink: true, about: "link" })).not.toContain("aria-invalid");
  });

  it("founder calendars opened by a signed link gets the bare header: no links into pages that need the token", () => {
    const view = { accounts: [], connectHref: "/admin/founder-calendars/connect", windows: "Mon-Fri 10:00-12:00", timeZone: "America/New_York", preview: [] };
    const linked = renderFounderCalendars({ ...view, auth: { k: "signed-link" } });
    expect(linked).not.toContain('class="adminnav"');
    expect(linked).not.toContain("/admin/logout");
    expect(linked).toContain("<h1>Founder calendars</h1>");
    const signedIn = renderFounderCalendars({ ...view, auth: { csrf: "csrf-token" } });
    expect(signedIn).toContain('<a href="/admin/founder-calendars" aria-current="page">Founder calendars</a>');
  });
});
