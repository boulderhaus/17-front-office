/**
 * Goals, not sentences, for the custom voice pipeline (voice v3).
 *
 * Three reviews of real call 3 agreed: what gave the voice away was code running a script (the server wrote the next
 * question, the voice appended it word for word, in a fixed order). A front-desk person has a loose sense of the few
 * things they need and otherwise talks to this caller. So for a pipeline call the server says what is still missing,
 * why the shop needs it, what is already known and any policy for it; the voice's model is the only author of the
 * words, and takes the goals in whatever order the call gives them.
 *
 * The plan, its tracker and its order are the same as every other voice's (domain/call-plan.ts); only the shop's own
 * questions move to the end ("just so Mike knows before coming out"), and the Telnyx assistant's answers are unchanged.
 */
import type { BusinessConfig, CallRecord, ToolEvent } from "../domain/models.js";
import { CallPlanTracker, expectsFor, type PlanExpects, type PlanMode, type PlanStep, type PlanStepId } from "../domain/call-plan.js";
import { ownerRef } from "./owner-words.js";

export type PipelineGoalId = PlanStepId | "goodbye";

export interface PipelineGoal {
  id: PipelineGoalId;
  /** What to find out or do, as a topic: never words to say. */
  about: string;
  /** Why the shop needs it, for the model to give when it fits ("so Dale knows where the job is"). */
  why: string;
  expects: PlanExpects;
  /** A rule for this goal (the booking policy, never read a number out, safety first). */
  policy?: string;
  /** near_end: ask it after the main things, with the reason (the shop's own questions). */
  when?: "now" | "near_end";
}

export interface PipelineGoals {
  /** The goal to move on next, if the caller gives nothing else to react to. */
  goal: PipelineGoal;
  /** Every goal still open, in a sensible order; any of them may be taken when the caller offers it. */
  open: PipelineGoalId[];
  /** What the call's record already holds: never ask for these again. */
  known: Record<string, string>;
  mode: PlanMode;
}

/** The booking policy the prompt states and the server's say lines follow (pipeline-say.ts). */
export function bookingPolicy(owner: string): string {
  return `Call check_availability. Two or more open: offer exactly two, as a choice. One: offer it. None: say so with the reason and ${owner}'s name, then ask what day is best, so ${owner} knows. Never a bare "what day and time suits you?".`;
}

function goalFor(step: PlanStep, owner: string, questionIndex: number): PipelineGoal {
  const expects = expectsFor(step);
  switch (step.id) {
    case "safety":
      return { id: "safety", about: "get them out of the building and calling 911 or the gas utility from outside", why: "their safety comes before anything", expects, policy: "First, before any other goal." };
    case "name":
      return { id: "name", about: "their name (a first name is fine)", why: `so ${owner} knows who to ask for`, expects };
    case "callback":
      return { id: "callback", about: "whether the number they're calling from is the best one to reach them", why: `so ${owner} can reach them`, expects, policy: "Never read the number out loud." };
    case "address":
      return { id: "address", about: "the address where they need the work", why: `so ${owner} knows where the job is`, expects, policy: "A partial or landmark answer: say back what they gave and ask only for the missing piece (number, street or city). Never invent or guess any part." };
    case "area":
      return { id: "area", about: "whether the shop goes out to that address: call check_service_area", why: "the shop only covers its own area", expects, policy: "A lookup: never guess coverage." };
    case "times":
      return { id: "times", about: "getting them on the schedule", why: `so ${owner} can come out`, expects, policy: bookingPolicy(owner) };
    case "problem":
      return { id: "problem", about: "what it's about, in their words", why: `so ${owner} knows what the call back is for`, expects };
    case "recap":
      return { id: "recap", about: "wrapping up: a short recap in their own words only if a time was booked or promised, otherwise just what happens next; then whether there's anything else", why: "so nothing's missed", expects, policy: "One turn. The callback is said once a call: leave it out here if it was said already." };
    default:
      return {
        id: step.id,
        about: `the shop's own question ${questionIndex}: "${step.question ?? ""}" (in your own words)`,
        why: `so ${owner} knows before coming out`,
        expects,
        policy: "Near the end, with the reason, never bare in the middle.",
        when: "near_end",
      };
  }
}

const GOODBYE: (owner: string) => PipelineGoal = (owner) => ({
  id: "goodbye",
  about: "the goodbye",
  why: "everything is taken",
  expects: "free",
  policy: `Say what happens next and why (${owner} gets this now and will call), unless that was said already, then thanks and bye. Ask nothing.`,
});

/**
 * The call's goals as its record stands. `questions` is the shop's question list this call started with; `owner` the
 * owner's spoken first name (null: "the owner").
 */
export function pipelineGoals(input: {
  config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">;
  call: Pick<CallRecord, "fields" | "emergency">;
  questions: readonly string[];
  toolEvents: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>;
  booked: boolean;
  owner: string | null;
}): PipelineGoals {
  const owner = ownerRef(input.owner);
  const tracker = new CallPlanTracker(input.config, input.questions);
  tracker.applyFacts({
    fields: input.call.fields, toolEvents: input.toolEvents, emergency: input.call.emergency?.emergency === true,
    lifeSafety: input.call.emergency?.severity === "life_safety", booked: input.booked,
  });
  // The safety line is the voice's own (the utterance answer's emergency): not a goal it waits on.
  tracker.done.add("safety");
  const open = tracker.plan.filter((step) => !tracker.done.has(step.id) && !(step.id === "times" && tracker.timesBlocked));
  const own = (step: PlanStep) => step.id.startsWith("question_");
  // The shop's own questions go last before the recap: "just so Dale knows before coming out".
  const work = [...open.filter((step) => step.kind !== "recap" && !own(step)), ...open.filter(own), ...open.filter((step) => step.kind === "recap")];
  const index = (step: PlanStep) => input.questions.indexOf(step.question ?? "") + 1;
  const next = work[0];
  return {
    goal: next ? goalFor(next, owner, index(next)) : GOODBYE(owner),
    open: work.length ? work.map((step) => step.id) : ["goodbye"],
    known: knownFacts(input.call.fields, input.toolEvents, input.booked),
    mode: tracker.mode,
  };
}

function knownFacts(fields: CallRecord["fields"], toolEvents: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>, booked: boolean): Record<string, string> {
  const known: Record<string, string> = {};
  const clip = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);
  if (fields.problemDescription?.trim()) known.problem = clip(fields.problemDescription);
  if (fields.callerName?.trim()) known.name = clip(fields.callerName);
  if (fields.callbackNumber?.trim()) known.callback = "taken (never read it out)";
  if (fields.address?.trim()) known.address = clip(fields.address);
  for (const item of fields.extraAnswers ?? []) known[`answer: ${clip(item.question)}`] = clip(item.answer);
  const coverage = [...toolEvents].reverse().find((event) => event.tool === "coverage.check" && event.result === "success");
  const status = coverage?.metadata?.status;
  if (typeof status === "string") known.coverage = status;
  const looks = toolEvents.filter((event) => event.tool === "calendar.availability" && event.result === "success");
  if (looks.length) known.calendar = (looks.at(-1)?.metadata?.count ?? 0) === 0 ? "looked: nothing open" : "looked: times offered";
  if (booked) known.booking = "booked";
  return known;
}
