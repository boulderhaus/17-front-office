// node --test scripts/  Runs the get-task-allow line of testflight.sh against `plutil -p` samples (no build needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const script = readFileSync(new URL("./testflight.sh", import.meta.url), "utf8");
const guard = script.split("\n").find((line) => line.includes("get-task-allow"));
assert.ok(guard, "testflight.sh has a get-task-allow guard");

const run = (ent) => spawnSync("bash", ["-c", `ENT=$1; ${guard}; exit 0`, "bash", ent], { encoding: "utf8" });
// `exit 1` inside a { } group ends the shell, as it does in the script.
const sample = (value) => `{\n  "application-identifier" => "TEAM.co.callotto.app"\n  "get-task-allow" => ${value}\n}`;

test("get-task-allow => true (what plutil -p prints) stops the upload with exit 1", () => {
  const result = run(sample("true"));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /get-task-allow/);
});

test("get-task-allow => 1 still stops it", () => {
  assert.equal(run(sample("1")).status, 1);
});

test("get-task-allow => false or 0, or no key at all, passes", () => {
  for (const ent of [sample("false"), sample("0"), '{\n  "aps-environment" => "production"\n}']) assert.equal(run(ent).status, 0, ent);
});
