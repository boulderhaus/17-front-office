// node --test store/  (no App Store Connect access needed: the script must stop before it ever touches Apple)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("./asc-apply.mjs", import.meta.url).pathname;
// An empty home: no Apple key to find, so a run that got past the check would crash on that instead.
const home = mkdtempSync(join(tmpdir(), "asc-apply-"));
const run = (env) => spawnSync(process.execPath, [SCRIPT, "--review"], { env: { PATH: process.env.PATH, HOME: home, ...env }, encoding: "utf8" });

test("refuses to apply when DEMO_EMAIL or DEMO_PASSWORD is missing", () => {
  for (const env of [{}, { DEMO_EMAIL: "demo@example.com" }, { DEMO_PASSWORD: "pw" }, { DEMO_EMAIL: "", DEMO_PASSWORD: "pw" }]) {
    const result = run(env);
    assert.notEqual(result.status, 0, JSON.stringify(env));
    assert.match(result.stdout + result.stderr, /DEMO_EMAIL and DEMO_PASSWORD/, JSON.stringify(env));
  }
});
