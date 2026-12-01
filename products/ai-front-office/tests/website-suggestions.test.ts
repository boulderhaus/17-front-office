import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { gzipSync } from "node:zlib";
import { blockedAddress, fetchPublicPage, nodePageFetcher, htmlToText, LABEL_MAX, pagesToRead, parseSuggestions, priceOnSite, TEXT_MAX, websiteSuggestions, websiteUrl, WebsiteError, type PageFetcher, type Resolver, type SuggestionModel } from "../src/application/website-suggestions.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import type { Clock } from "../src/ports.js";
import { addable, addAllRows, markRows, MAX_SAVED_LINES, suggestionRows, withRows, type WebsiteSuggestions } from "../web/src/lib/website-suggestions.js";

// Made-up sites only: example.test names, documentation addresses. Nothing here touches a real site or model.
const PUBLIC = "93.184.216.34";
const publicResolver: Resolver = async () => [{ address: PUBLIC, family: 4 }];
const html = (body: string) => ({ status: 200, location: null, contentType: "text/html; charset=utf-8", body });

describe("Fill from your website: which addresses may be read", () => {
  it("refuses private, loopback, link-local, metadata and other non-public addresses", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "not-an-ip"]) {
      expect(blockedAddress(address), address).toBe(true);
    }
    expect(blockedAddress(PUBLIC)).toBe(false);
    expect(blockedAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("takes http(s) websites only, and adds https:// to a bare name", () => {
    expect(websiteUrl("sampleplumbing.example.test").href).toBe("https://sampleplumbing.example.test/");
    expect(websiteUrl("http://sampleplumbing.example.test/services").href).toBe("http://sampleplumbing.example.test/services");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "ftp://sampleplumbing.example.test", "data:text/html,hi", "", "two words.com"]) {
      expect(() => websiteUrl(bad), bad).toThrow(WebsiteError);
    }
  });

  it("refuses localhost, IP addresses that aren't public, logins and ports before any lookup", () => {
    for (const bad of ["localhost", "http://localhost:3000", "localhost:3000", "http://127.0.0.1/", "http://2130706433/", "http://[::1]/", "http://169.254.169.254/latest/meta-data", "http://intranet/", "http://shop.local/", "https://user:pass@sampleplumbing.example.test/", "https://sampleplumbing.example.test:8443/"]) {
      expect(() => websiteUrl(bad), bad).toThrow(WebsiteError);
    }
  });

  it("refuses a public-looking name that resolves to a private address, before connecting", async () => {
    let connected = false;
    const fetchPage: PageFetcher = async () => { connected = true; return html("hi"); };
    await expect(fetchPublicPage(websiteUrl("sneaky.example.test"), { resolve: async () => [{ address: "10.0.0.7", family: 4 }], fetchPage })).rejects.toThrow(/isn’t a public website/);
    // Any one private address among several is enough to refuse.
    await expect(fetchPublicPage(websiteUrl("sneaky.example.test"), { resolve: async () => [{ address: PUBLIC, family: 4 }, { address: "127.0.0.1", family: 4 }], fetchPage })).rejects.toThrow(WebsiteError);
    expect(connected).toBe(false);
  });

  it("checks every redirect: one to a private address is refused, never opened", async () => {
    const opened: string[] = [];
    const resolve: Resolver = async (host) => [{ address: host === "inside.example.test" ? "192.168.0.10" : PUBLIC, family: 4 }];
    const fetchPage: PageFetcher = async ({ url, address }) => {
      opened.push(`${url.hostname}@${address.address}`);
      if (url.pathname === "/") return { status: 302, location: "http://inside.example.test/admin", contentType: "", body: "" };
      return html("secret");
    };
    await expect(fetchPublicPage(websiteUrl("sampleplumbing.example.test"), { resolve, fetchPage })).rejects.toThrow(/isn’t a public website/);
    expect(opened).toEqual([`sampleplumbing.example.test@${PUBLIC}`]);
    // A redirect straight to a metadata or loopback IP, or to file:, is refused the same way.
    for (const location of ["http://169.254.169.254/latest/meta-data", "http://127.0.0.1:8080/", "file:///etc/passwd"]) {
      const hop: PageFetcher = async ({ url }) => (url.pathname === "/" ? { status: 301, location, contentType: "", body: "" } : html("x"));
      await expect(fetchPublicPage(websiteUrl("sampleplumbing.example.test"), { resolve: publicResolver, fetchPage: hop }), location).rejects.toThrow(WebsiteError);
    }
  });

  it("follows at most 3 redirects, connecting to the address it checked", async () => {
    const hops: string[] = [];
    const fetchPage: PageFetcher = async ({ url, address, maxBytes }) => {
      expect(address.address).toBe(PUBLIC);
      expect(maxBytes).toBe(1_500_000);
      hops.push(url.pathname);
      const step = Number(url.pathname.slice(1) || "0");
      return step < 3 ? { status: 302, location: `/${step + 1}`, contentType: "", body: "" } : html("<p>Made it</p>");
    };
    const page = await fetchPublicPage(websiteUrl("sampleplumbing.example.test"), { resolve: publicResolver, fetchPage });
    expect(page.url.pathname).toBe("/3");
    expect(hops).toEqual(["/", "/1", "/2", "/3"]);
    const endless: PageFetcher = async ({ url }) => ({ status: 302, location: `${url.pathname}x`, contentType: "", body: "" });
    await expect(fetchPublicPage(websiteUrl("sampleplumbing.example.test"), { resolve: publicResolver, fetchPage: endless })).rejects.toThrow(/couldn’t open/);
  });
});

describe("Fill from your website: reading the pages", () => {
  const home = `<html><head><title>Sample Plumbing</title><meta name="description" content="Drains &amp; water heaters"><script>var price = "$1";</script><style>p{}</style></head>
    <body><nav><a href="/services">Our Services</a><a href="/pricing">Prices</a><a href="/faq">FAQ</a><a href="/about">About us</a><a href="https://other.example.test/pricing">Elsewhere</a><a href="/menu.pdf">Price sheet</a></nav>
    <!-- <a href="/hidden-prices">hidden</a> --><h1>Drain cleaning $189</h1><p>Main line extra.</p></body></html>`;

  it("strips a page to its words: no scripts, styles or comments", () => {
    const text = htmlToText(home);
    expect(text).toContain("Sample Plumbing");
    expect(text).toContain("Drains & water heaters");
    expect(text).toContain("Drain cleaning $189");
    expect(text).not.toContain("var price");
    expect(text).not.toContain("hidden");
  });

  it("picks up to 3 same-site pages about services, prices or questions", () => {
    const picked = pagesToRead(home, new URL("https://sampleplumbing.example.test/")).map((url) => url.pathname);
    expect(picked).toHaveLength(3);
    expect(picked.sort()).toEqual(["/faq", "/pricing", "/services"]);
  });

  it("never stalls on a huge page with unclosed tags", () => {
    const started = Date.now();
    htmlToText("<script>".repeat(50_000) + "x".repeat(500_000));
    htmlToText("<".repeat(400_000) + ">");
    htmlToText("<title " + "<meta ".repeat(100_000) + ">");
    pagesToRead("<a ".repeat(50_000), new URL("https://sampleplumbing.example.test/"));
    pagesToRead("<a href=/pricing>".repeat(50_000) + "x".repeat(500_000) + "</a>", new URL("https://sampleplumbing.example.test/"));
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("gives up on a slow DNS lookup when the time runs out", async () => {
    const never: Resolver = () => new Promise(() => undefined);
    await expect(fetchPublicPage(websiteUrl("sampleplumbing.example.test"), { resolve: never, fetchPage: async () => html("x"), signal: AbortSignal.timeout(50) })).rejects.toThrow(/couldn’t open/);
  });

  it("settles a cut-off compressed page at the timeout, and keeps only the first 1.5 MB", async () => {
    const full = gzipSync(Buffer.from("<p>Drain cleaning $189</p>".repeat(2_000)));
    const local = createServer((request, response) => {
      if (request.url === "/cut") { response.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }); response.write(full.subarray(0, 40)); return; }
      response.writeHead(200, { "content-type": "text/html" });
      response.end("x".repeat(2_000));
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const port = (local.address() as { port: number }).port;
    try {
      const address = { address: "127.0.0.1", family: 4 };
      await expect(nodePageFetcher({ url: new URL(`http://sampleplumbing.example.test:${port}/cut`), address, signal: AbortSignal.timeout(300), maxBytes: 1_500_000 })).rejects.toThrow();
      const capped = await nodePageFetcher({ url: new URL(`http://sampleplumbing.example.test:${port}/big`), address, signal: AbortSignal.timeout(2_000), maxBytes: 500 });
      expect(capped.body).toHaveLength(500);
    } finally {
      local.closeAllConnections();
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });
});

describe("Fill from your website: the model's answer", () => {
  const site = "Drain cleaning $189. Main line extra. Water heater install from $1,450. Free estimates. We service all major brands.";

  it("keeps a price only when the site says it", () => {
    expect(priceOnSite("$189", site)).toBe(true);
    expect(priceOnSite("$1,450", site)).toBe(true);
    expect(priceOnSite("Free", site)).toBe(true);
    expect(priceOnSite("$199", site)).toBe(false);
    expect(priceOnSite("$18", site)).toBe(false);
    expect(priceOnSite("Call for price", site)).toBe(false);
  });

  it("parses the JSON, drops invented prices and em dashes, and clips to the save path's limits", () => {
    const raw = "```json\n" + JSON.stringify({
      offerings: [
        { label: "Drain cleaning", price: "$189", note: "Main line extra" },
        { label: "Water heater: install", price: "$1,450", note: "From — depends on size" },
        { label: "Sewer camera", price: "$249", note: "" },
        { label: "drain cleaning", price: "$189", note: "" },
        { label: "L".repeat(400), price: "", note: "N".repeat(3_000) },
        { label: "", price: "$5" },
        "not an object",
      ],
      answers: [
        { question: "Brands", answer: "We service all major brands — even old ones." },
        { question: "Q".repeat(400), answer: "A".repeat(5_000) },
        { question: "Empty", answer: "" },
      ],
    }) + "\n```";
    const result = parseSuggestions(raw, site);
    expect(result.offerings.map((item) => item.label)).toEqual(["Drain cleaning", "Water heater install", "Sewer camera", "L".repeat(LABEL_MAX)]);
    expect(result.offerings[0]).toEqual({ label: "Drain cleaning", price: "$189", note: "Main line extra" });
    expect(result.offerings[1]!.note).toBe("From, depends on size");
    // $249 is not on the site: the price is dropped, the offering stays for the owner to price.
    expect(result.offerings[2]!.price).toBe("");
    expect(result.offerings[3]!.price.length + result.offerings[3]!.note.length).toBeLessThanOrEqual(TEXT_MAX);
    expect(result.answers).toHaveLength(2);
    expect(result.answers[0]!.answer).toBe("We service all major brands, even old ones.");
    expect(result.answers[1]!.question.length).toBeLessThanOrEqual(LABEL_MAX);
    expect(result.answers[1]!.answer.length).toBeLessThanOrEqual(TEXT_MAX);
    for (const item of [...result.offerings.map((entry) => `${entry.label}${entry.price}${entry.note}`), ...result.answers.map((entry) => `${entry.question}${entry.answer}`)]) expect(item).not.toMatch(/[—\n]/);
  });

  it("gives nothing for an answer that isn't JSON", () => {
    expect(parseSuggestions("Sorry, I can't help with that.", site)).toEqual({ offerings: [], answers: [] });
    expect(parseSuggestions(null, site)).toEqual({ offerings: [], answers: [] });
    expect(parseSuggestions("{not json}", site)).toEqual({ offerings: [], answers: [] });
  });

  it("reads the homepage and its pages, and hands their words to the model", async () => {
    const pages: Record<string, string> = {
      "/": `<a href="/pricing">Pricing</a><a href="/faq">FAQ</a><p>Sample Plumbing</p>`,
      "/pricing": "<p>Drain cleaning $189</p>",
      "/faq": "<p>Do you offer financing? Yes, on new water heaters.</p>",
    };
    const fetchPage: PageFetcher = async ({ url }) => (pages[url.pathname] ? html(pages[url.pathname]!) : { status: 404, location: null, contentType: "text/html", body: "" });
    let asked = "";
    const model: SuggestionModel = async ({ messages }) => {
      asked = messages.map((message) => message.content).join("\n");
      return JSON.stringify({ offerings: [{ label: "Drain cleaning", price: "$189", note: "" }, { label: "Sewer camera", price: "$300", note: "" }], answers: [{ question: "Financing", answer: "Yes, on new water heaters." }] });
    };
    const result = await websiteSuggestions(websiteUrl("sampleplumbing.example.test"), { tenantId: "demo", resolve: publicResolver, fetchPage, model });
    expect(result?.pages).toBe(3);
    expect(asked).toContain("Drain cleaning $189");
    expect(asked).toContain("financing");
    expect(asked).toMatch(/Never guess/);
    expect(result?.offerings).toEqual([{ label: "Drain cleaning", price: "$189", note: "" }, { label: "Sewer camera", price: "", note: "" }]);
    expect(result?.answers).toEqual([{ question: "Financing", answer: "Yes, on new water heaters." }]);
  });
});

describe("Fill from your website: the owner API", () => {
  let server: Server;
  let baseUrl: string;
  let store: InMemoryStore;
  const clock: Clock = { now: () => new Date("2026-12-01T15:00:00.000Z") };
  let modelCalls = 0;

  async function start(model: SuggestionModel | null) {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787" });
    const fetchPage: PageFetcher = async () => html("<p>Drain cleaning $189</p>");
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined, websiteReader: { resolve: publicResolver, fetchPage, model } }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }
  beforeEach(() => { modelCalls = 0; });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function signUp() {
    const email = `owner-${Math.random().toString(36).slice(2, 8)}@synthetic.example`;
    const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Synthetic Plumbing", email, password: "long-password-for-tests", phone: "+15555550142", trade: "plumbing" }) });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const settings = await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string };
    return (body: unknown, csrf = settings.csrf) => fetch(`${baseUrl}/api/app/website-suggestions`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
  }
  const model: SuggestionModel = async () => { modelCalls++; return JSON.stringify({ offerings: [{ label: "Drain cleaning", price: "$189", note: "" }], answers: [] }); };

  it("needs a signed-in owner and the CSRF token", async () => {
    await start(model);
    const anonymous = await fetch(`${baseUrl}/api/app/website-suggestions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "sampleplumbing.example.test" }) });
    expect(anonymous.status).toBe(401);
    const post = await signUp();
    expect((await post({ url: "sampleplumbing.example.test" }, "wrong")).status).toBe(403);
  });

  it("answers with suggestions, refuses a private address, and says when it isn't available", async () => {
    await start(model);
    const post = await signUp();
    const ok = await post({ url: "sampleplumbing.example.test" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ available: true, offerings: [{ label: "Drain cleaning", price: "$189", note: "" }], answers: [], pages: 1 });
    const local = await post({ url: "http://127.0.0.1/" });
    expect(local.status).toBe(400);
    expect(((await local.json()) as { error: string }).error).toMatch(/public website/);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await start(null);
    const off = await (await signUp())({ url: "sampleplumbing.example.test" });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ available: false, message: expect.stringMatching(/isn’t available/) });
  });

  it("allows 5 reads an hour per shop", async () => {
    await start(model);
    const post = await signUp();
    for (let index = 0; index < 5; index++) expect((await post({ url: "sampleplumbing.example.test" })).status).toBe(200);
    expect((await post({ url: "sampleplumbing.example.test" })).status).toBe(429);
    expect(modelCalls).toBe(5);
  });
});

describe("Fill from your website: the owner's review (add, skip, add all)", () => {
  const reply: WebsiteSuggestions = {
    available: true, pages: 2,
    offerings: [
      { label: "Drain cleaning", price: "$189", note: "Main line extra" },
      { label: "Water heater install", price: "", note: "Gas or electric" },
      { label: "AC tune-up", price: "$129", note: "" },
    ],
    answers: [{ question: "Brands", answer: "We service all major brands." }, { question: "Financing", answer: "Yes, on new systems." }],
  };

  it("marks what the list already has, and an offering with no price as needing one", () => {
    const rows = suggestionRows(reply, "AC tune-up: $99", "");
    expect(rows.map((row) => [row.label, row.state])).toEqual([["Drain cleaning", "new"], ["Water heater install", "new"], ["AC tune-up", "onList"], ["Brands", "new"], ["Financing", "new"]]);
    expect(rows[0]!.text).toBe("$189. Main line extra.");
    expect(addable(rows[0]!)).toBe(true);
    expect(addable(rows[1]!)).toBe(false);
    expect(addable(rows[2]!)).toBe(false);
  });

  it("Add puts one line at the end of the saved list, in the saved format", () => {
    const rows = suggestionRows(reply, "Service call: $89", "");
    const next = withRows("Service call: $89", [rows[0]!]);
    expect(next.text).toBe("Service call: $89\nDrain cleaning: $189. Main line extra.");
    expect(next.added.map((row) => row.key)).toEqual([rows[0]!.key]);
    expect(markRows(rows, [rows[0]!.key], "added")[0]!.state).toBe("added");
  });

  it("Skip leaves the list alone and takes the row out of Add all", () => {
    const rows = suggestionRows(reply, "", "");
    const skipped = markRows(rows, [rows[3]!.key], "skipped");
    expect(skipped[3]!.state).toBe("skipped");
    expect(addAllRows(skipped).map((row) => row.label)).toEqual(["Drain cleaning", "AC tune-up", "Financing"]);
  });

  it("Add all adds every waiting row with words, never a name twice, and stops at 50 lines", () => {
    const rows = suggestionRows(reply, "", "");
    const all = addAllRows(rows);
    expect(all.map((row) => row.label)).toEqual(["Drain cleaning", "AC tune-up", "Brands", "Financing"]);
    const prices = withRows("", all.filter((row) => row.kind === "offering"));
    expect(prices.text).toBe("Drain cleaning: $189. Main line extra.\nAC tune-up: $129");
    expect(withRows("drain cleaning: $150", all.filter((row) => row.kind === "offering")).added.map((row) => row.label)).toEqual(["AC tune-up"]);
    const full = Array.from({ length: MAX_SAVED_LINES - 1 }, (_, index) => `Topic ${index}: Answer ${index}`).join("\n");
    const capped = withRows(full, all.filter((row) => row.kind === "answer"));
    expect(capped.added.map((row) => row.label)).toEqual(["Brands"]);
    expect(capped.full).toBe(true);
    expect(capped.text.split("\n")).toHaveLength(MAX_SAVED_LINES);
  });
});
