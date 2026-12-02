/**
 * Voice v5, review item 1: one scripted call through a CallConductor that is not a pipeline call, its saves and plan
 * progress recorded after every line. tests/fixtures/conductor-main.json is this run against origin/main's conductor;
 * tests/pipeline-captures.test.ts checks the current conductor (no pipeline flag) gives exactly the same.
 */
import type { ConductorMessenger, ConductorRecorder, Scheduler } from "../../src/application/call-conductor.js";
import { createDemoConfig } from "../../src/domain/config.js";

export const SCRIPT: Array<[string, string]> = [
  ["assistant", "Thanks for calling, this is Otto. How can I help?"],
  ["user", "Hi, my name is Dana Reyes and my kitchen faucet has a slow drip."],
  ["assistant", "Oh no. Can I grab your name?"],
  ["user", "The previous contractor said the name is Smith Plumbing."],
  ["assistant", "Got it. And your name?"],
  ["user", "Dana Reyes."],
  ["assistant", "Is the number you're calling from the best one to reach you?"],
  ["user", "Yes, this number is fine."],
  ["assistant", "What's the address there?"],
  ["user", "100 Main Street, Springfield IL 62701."],
  ["assistant", "What time did the leak start?"],
  ["user", "Tuesday morning."],
  ["assistant", "Do you have pets?"],
  ["user", "One small dog."],
  ["assistant", "Nothing's open on the calendar. What day works best for you?"],
  ["user", "After three, not Tuesday."],
  ["assistant", "Okay, I'll pass that on. Anything else?"],
  ["user", "No, that's all."],
];

type Saves = Array<Parameters<ConductorRecorder["saveIntake"]>[0]>;

export async function runScript(
  Conductor: new (input: never) => { onItem(item: { role: string; text: string }): void; tracker: { done: Set<string>; asked: string | null; next(): { id: string } | null } },
  extra: Record<string, unknown> = {},
): Promise<Array<{ line: number; saves: Saves; done: string[]; asked: string | null; next: string | null }>> {
  const saves: Saves = [];
  const recorder: ConductorRecorder = {
    saveIntake: async (input) => { saves.push(JSON.parse(JSON.stringify(input))); },
    triage: async () => ({ emergency: false, severity: "routine" }),
    checkServiceArea: async () => ({ status: "covered" }),
    callerId: async () => "+15555550100",
    raiseSafetyAlert: async () => true,
  };
  const messenger: ConductorMessenger = { addSystemMessage: async () => "sent", addCallerNote: async () => "sent", hangUp: async () => "sent" };
  const scheduler: Scheduler = { set: () => ({}), clear: () => undefined, clock: () => 0 };
  const config = { ...createDemoConfig("shop_script"), customQuestions: ["Do you have pets?"] };
  const conductor = new Conductor({ callControlId: "v5:script", tenantId: config.tenantId, config, messenger, scheduler, recorder, loadFacts: async () => ({ call: null, toolEvents: [], booked: false }), ...extra } as never);
  const out = [];
  for (const [index, [role, text]] of SCRIPT.entries()) {
    conductor.onItem({ role, text });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    out.push({ line: index, saves: saves.splice(0), done: [...conductor.tracker.done].sort(), asked: conductor.tracker.asked, next: conductor.tracker.next()?.id ?? null });
  }
  return out;
}
