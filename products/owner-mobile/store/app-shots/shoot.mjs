// Captures owner-app pages from seed-server.ts the way an iPhone 17 Pro shows them (402x874 pt at 3x = 1206x2622, a
// touch phone), into app-shots/web/<name>.png. Uses headless Chrome over the DevTools protocol (device emulation;
// --window-size alone lays the page out wider than a phone).
// Usage (from products/ai-front-office, for its ws package): node ../owner-mobile/store/app-shots/shoot.mjs name=/app/path[#js] ...
// Each shot: name=path, then optional "|js" run in the page before the shutter (scrolling, opening a row).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(path.resolve("package.json"));
const WebSocket = require("ws");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.PORT || 48790), DEBUG = 9333;
const H = Number(process.env.SHOT_H || 874);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${DEBUG}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${DEBUG}/json`)).json(); break; } catch { await sleep(200); } }
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.on("open", r));
let seq = 0; const waiting = new Map();
ws.on("message", (m) => { const msg = JSON.parse(m); if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } });
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await send("Emulation.setDeviceMetricsOverride", { width: 402, height: H, deviceScaleFactor: 3, mobile: true });
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Page.enable");
await send("Runtime.enable");
fs.mkdirSync(path.join(HERE, "web"), { recursive: true });
for (const arg of process.argv.slice(2)) {
  const [name, rest] = arg.split(/=(.*)/s);
  const [url, js] = rest.split(/\|(.*)/s);
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/__login?next=${encodeURIComponent(url)}` });
  await sleep(2500);
  await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" });
  await sleep(300);
  if (js) { const r = await send("Runtime.evaluate", { expression: js, awaitPromise: true, replMode: true }); if (r.result?.exceptionDetails) console.error(name, r.result.exceptionDetails.text); else if (typeof r.result?.result?.value === "string") console.log(name, r.result.result.value); await sleep(900); }
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(HERE, "web", `${name}.png`), Buffer.from(shot.result.data, "base64"));
  console.log(path.join(HERE, "web", `${name}.png`));
}
ws.close(); chrome.kill(); await sleep(800); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
