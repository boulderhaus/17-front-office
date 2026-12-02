// Writes www/server.js so the offline screen's "Try again" returns to the server this build loads.
import { writeFileSync } from "node:fs";

const url = new URL(process.env.CALLOTTO_SERVER_URL ?? "https://callotto.co/app");
if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("CALLOTTO_SERVER_URL must be https (or localhost for the simulator)");
writeFileSync(new URL("../www/server.js", import.meta.url), `window.CALLOTTO_SERVER_URL = ${JSON.stringify(url.toString())};\n`);
console.log(`www/server.js -> ${url}`);
