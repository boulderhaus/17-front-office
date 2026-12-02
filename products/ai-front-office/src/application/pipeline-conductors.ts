import type { BusinessConfig, CallRecord } from "../domain/models.js";
import { OFFICE_PREFIX, type PlanExpects } from "../domain/call-plan.js";
import type { Store } from "../ports.js";
import { ADDRESS_CITY_QUESTION, CallConductor, conductorQuestions, type ConductorMessenger, type ConductorRecorder, type Scheduler } from "./call-conductor.js";
import type { CallService } from "./call-service.js";
import { conductorFacts, serviceRecorder } from "./conductor-recorder.js";
import { callSteps } from "../domain/call-steps.js";
import type { PipelineGoal, PipelineGoalId } from "../voice/pipeline-goal.js";

/** What /pipeline/calls/utterance answers. */
export interface PipelineUtteranceAnswer {
  /** The call just became an emergency (or a more pressing one): the safety words to say first. Once per level. */
  emergency?: { severity: "urgent" | "life_safety"; instruction: string };
  /** The plan's next step for the voice, from the conductor: an instruction to follow in its own words, never read out. */
  next_question?: string;
  /** What the next question waits for, from the plan step (endpointing in the pipeline). Present with next_question. */
  expects?: PlanExpects;
  /** The plan is done (or the caller is leaving): say the goodbye in next_question, then end the call. */
  hang_up?: boolean;
  /** Voice v3: the goal to move on next, every goal still open and what is known (voice/pipeline-goal.ts). */
  goal?: PipelineGoal;
  open_goals?: PipelineGoalId[];
  known?: Record<string, string>;
  /**
   * Voice v6: lookups the server ran itself on this line (the area once the address is heard, then the open times once
   * the area is covered), each the same answer the tool route gives (say line included). The voice speaks the say line
   * at once and puts the result in its model's context as a finished lookup, so the model makes no tool round.
   */
  lookups?: PipelineLookup[];
}

export interface PipelineLookup {
  tool: "check_service_area" | "check_availability";
  arguments: Record<string, unknown>;
  result: unknown;
}

/** What the server needs from the HTTP layer to run and word a lookup exactly as the tool routes do. */
export interface PipelineLookupDeps {
  /** The tool route's answer for a pipeline call: say line, expects and goals added (http/app.ts). */
  answer(tool: PipelineLookup["tool"], providerCallId: string, result: Record<string, unknown>): Promise<unknown>;
  /** The open times for the next week, as check_availability runs them. */
  availability(tenantId: string, providerCallId: string): Promise<Record<string, unknown>>;
}

/** How long one utterance may wait for the saves, triage and area check it set off. */
export const PIPELINE_SETTLE_MS = 3_500;
/** A conductor nobody fed for this long is dropped (a call lasts at most seven minutes). */
const IDLE_TTL_MS = 15 * 60_000;
/** Bounds the conductors one replica keeps. */
const MAX_CONDUCTORS = 1_000;

const EMERGENCY_RANK = { routine: 0, urgent: 1, life_safety: 2 } as const;
const LIFE_SAFETY_WORDS = "Tell them first: leave the building now and call 911 or the gas utility from outside. Then get only their name, number and where they are. The owner has been alerted.";
const URGENT_WORDS = "This is urgent and the owner has been alerted. Get their name, number and where they are; never promise a time.";

/** The conductor's timers belong to the voice pipeline now (turn-taking, silence, the hang-up): none of them fires here. */
const noTimers: Scheduler = { set: () => ({}), clear: () => undefined, clock: () => Date.now() };

interface Entry {
  conductor: CallConductor;
  /** Notes the conductor wrote during the current utterance. */
  notes: string[];
  hangUp: boolean;
  /** Saves and lookups still running. */
  pending: Set<Promise<unknown>>;
  /** Utterances of one call run one at a time, in order. */
  queue: Promise<unknown>;
  usedAt: number;
  announced: keyof typeof EMERGENCY_RANK;
  /** Finished lookups not yet given to the voice (raw results: worded when delivered). Nothing found is dropped. */
  ready: PipelineLookup[];
  /** The server's own open-times lookup: once a call; a lookup that threw may be tried once more. */
  times: { state: "idle" | "running" | "done" | "gave_up"; failures: number; promise: Promise<void> | null };
}

/** How long from a line's arrival its answer may wait for the server's own lookups (the voice gives up at 4 s). */
export const PIPELINE_LOOKUP_BUDGET_MS = 1_500;

/**
 * The speech-to-speech conductor (application/call-conductor.ts), driven by the custom voice pipeline instead of
 * Telnyx's conversation stream: one per live pipeline call, kept in this process. Each caller line is captured and
 * triaged through the same recorder the event stream uses (an emergency queues the owner's alert the moment it is
 * heard; the heard address wins over a later tool save), and what the conductor would have told the voice comes back
 * in the HTTP answer instead of a Telnyx system message. Utterances for one call must reach one replica; a replica
 * that never saw the call starts a fresh conductor from the call's record.
 */
export class PipelineConductors {
  readonly #calls = new Map<string, Entry>();

  constructor(private readonly deps: { store: Store; service: CallService; log?: (entry: Record<string, unknown>) => void; settleMs?: number; now?: () => number; ownerName?: (tenantId: string) => Promise<string | null>; lookups?: PipelineLookupDeps }) {}

  async utterance(input: { call: CallRecord; config: BusinessConfig; role: "user" | "assistant"; text: string }): Promise<PipelineUtteranceAnswer> {
    const entry = this.#entry(input.call, input.config);
    const arrived = this.#now();
    const run = entry.queue.then(() => this.#feed(entry, input, arrived));
    entry.queue = run.catch(() => undefined);
    return run;
  }

  /** The call ended: its conductor goes. */
  end(providerCallId: string): void {
    this.#calls.get(providerCallId)?.conductor.end();
    this.#calls.delete(providerCallId);
  }

  get size(): number {
    return this.#calls.size;
  }

  /**
   * The model asked for a lookup the server already ran or is running (voice v6): its result, once, instead of a second
   * lookup. Null when there is none (the tool runs as usual).
   */
  async takeLookup(providerCallId: string, tool: PipelineLookup["tool"]): Promise<Record<string, unknown> | null> {
    const entry = this.#calls.get(providerCallId);
    if (!entry) return null;
    if (tool === "check_availability" && entry.times.state === "running" && entry.times.promise) await entry.times.promise;
    const at = entry.ready.findIndex((lookup) => lookup.tool === tool);
    if (at < 0) return null;
    const [lookup] = entry.ready.splice(at, 1);
    return lookup!.result as Record<string, unknown>;
  }

  async #feed(entry: Entry, input: { call: CallRecord; role: "user" | "assistant"; text: string }, arrived: number = this.#now()): Promise<PipelineUtteranceAnswer> {
    entry.notes = [];
    entry.hangUp = false;
    entry.usedAt = this.#now();
    entry.conductor.onItem({ role: input.role, text: input.text });
    await this.#settle(entry);
    const answer: PipelineUtteranceAnswer = {};
    const call = await this.deps.store.getCallByProviderId(input.call.providerCallId).catch(() => null);
    const severity = call?.emergency?.emergency ? call.emergency.severity : "routine";
    if (severity !== "routine" && EMERGENCY_RANK[severity] > EMERGENCY_RANK[entry.announced]) {
      entry.announced = severity;
      answer.emergency = { severity, instruction: severity === "life_safety" ? LIFE_SAFETY_WORDS : URGENT_WORDS };
    }
    const closing = entry.hangUp || entry.conductor.phase === "goodbye" || entry.conductor.phase === "ended";
    const note = entry.notes.at(-1);
    if (note) {
      // The conductor's note for its next step; what it waits for is the step whose question it quotes.
      answer.next_question = note.startsWith(OFFICE_PREFIX) ? capitalized(note.slice(OFFICE_PREFIX.length).trim()) : note;
    } else if (!closing) {
      // No new note (the step did not change): the plan's next question as the call's record stands, as tools give it.
      const question = await this.deps.service.nextQuestionForCall(input.call.providerCallId).catch(() => undefined);
      if (question) answer.next_question = question;
    }
    if (answer.next_question) {
      answer.expects = closing ? "free" : answer.next_question.includes(ADDRESS_CITY_QUESTION)
        ? "address"
        : await this.deps.service.expectsForLine(input.call.providerCallId, answer.next_question).catch(() => "free" as const);
    }
    if (closing) answer.hang_up = true;
    else if (!answer.emergency) {
      const lookups = await this.#lookups(entry, call, arrived);
      if (lookups.length) answer.lookups = lookups;
    }
    if (!closing) {
      // The call's goals as its record now stands (the saves this line set off are in): the voice words the questions.
      const owner = await this.deps.ownerName?.(input.call.tenantId).catch(() => null) ?? null;
      const goals = await this.deps.service.pipelineGoalsForCall(input.call.providerCallId, owner).catch(() => undefined);
      if (goals) Object.assign(answer, { goal: goals.goal, open_goals: goals.open, known: goals.known });
    }
    return answer;
  }

  /**
   * Voice v6: the lookups ready for the voice. The conductor's area check on the heard address is one; open times start
   * once that shop's steps allow (covered when it checks its area, else the address when it asks one, else the problem),
   * once a call, never in an emergency and never after a look already on record. The answer waits for them only until
   * PIPELINE_LOOKUP_BUDGET_MS after the line arrived; a slower one finishes in the background and goes with the next
   * answer, or to the model's own call for it (takeLookup). A decoration that fails gives the plain result.
   */
  async #lookups(entry: Entry, call: CallRecord | null, arrived: number): Promise<PipelineLookup[]> {
    const deps = this.deps.lookups;
    if (!deps || !call || call.emergency?.emergency) return [];
    await this.#startTimes(entry, call).catch(() => undefined);
    const left = arrived + PIPELINE_LOOKUP_BUDGET_MS - this.#now();
    if (entry.times.state === "running" && entry.times.promise && left > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([entry.times.promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, left); })]);
      clearTimeout(timer);
    }
    const out: PipelineLookup[] = [];
    for (const lookup of entry.ready.splice(0)) {
      const raw = lookup.result as Record<string, unknown>;
      const result = await deps.answer(lookup.tool, call.providerCallId, raw).catch((error: unknown) => {
        this.deps.log?.({ level: "warn", event: "pipeline_lookup_wording_failed", tool: lookup.tool, error: error instanceof Error ? error.name : "unknown" });
        return raw;
      });
      out.push({ ...lookup, result });
    }
    return out;
  }

  async #startTimes(entry: Entry, call: CallRecord): Promise<void> {
    const deps = this.deps.lookups;
    if (!deps || entry.times.state !== "idle") return;
    const steps = callSteps(await this.deps.store.getConfig(call.tenantId));
    if (!steps.offerTimes) return;
    const events = await this.deps.store.listToolEvents(call.id);
    // A look already on record (the model's own, or this server's before a restart): never another.
    if (events.some((event) => event.tool === "calendar.availability")) {
      entry.times.state = "done";
      return;
    }
    let ready: boolean;
    if (steps.askAddress && steps.checkServiceArea) {
      const coverage = [...events].reverse().find((event) => event.tool === "coverage.check" && event.result === "success");
      ready = coverage?.metadata?.status === "covered";
    } else if (steps.askAddress) {
      ready = Boolean(call.fields.address?.trim());
    } else {
      ready = Boolean(call.fields.problemDescription?.trim());
    }
    if (!ready) return;
    entry.times.state = "running";
    entry.times.promise = deps.availability(call.tenantId, call.providerCallId).then((result) => {
      entry.times.state = "done";
      entry.conductor.tracker.onToolResult("check_availability", result);
      entry.ready.push({ tool: "check_availability", arguments: {}, result });
    }, (error: unknown) => {
      // Nothing in hand: tried once more on a later line, then left to the model.
      entry.times.failures += 1;
      entry.times.state = entry.times.failures >= 2 ? "gave_up" : "idle";
      this.deps.log?.({ level: "warn", event: "pipeline_times_lookup_failed", failures: entry.times.failures, error: error instanceof Error ? error.name : "unknown" });
    }).finally(() => { entry.times.promise = null; });
  }

  /** Waits for the saves and lookups this line set off, and the ones they set off in turn, within the budget. */
  async #settle(entry: Entry): Promise<void> {
    const deadline = this.#now() + (this.deps.settleMs ?? PIPELINE_SETTLE_MS);
    for (;;) {
      await nextTick();
      if (entry.pending.size === 0) {
        await nextTick();
        if (entry.pending.size === 0) return;
      }
      const left = deadline - this.#now();
      if (left <= 0) {
        this.deps.log?.({ level: "warn", event: "pipeline_utterance_slow", pending: entry.pending.size });
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...entry.pending]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
      ]);
      clearTimeout(timer);
    }
  }

  #entry(call: CallRecord, config: BusinessConfig): Entry {
    const existing = this.#calls.get(call.providerCallId);
    if (existing) return existing;
    this.#prune();
    const pending = new Set<Promise<unknown>>();
    const track = <T>(promise: Promise<T>): Promise<T> => {
      pending.add(promise);
      void promise.then(() => pending.delete(promise), () => pending.delete(promise));
      return promise;
    };
    let entry: Entry;
    // Made before the recorder that fills it: no window where an area result has nowhere to go.
    const ready: PipelineLookup[] = [];
    const inner = serviceRecorder(this.deps.store, this.deps.service, { tenantId: call.tenantId, callControlId: call.providerCallId });
    const recorder: ConductorRecorder = {
      saveIntake: (value) => track(inner.saveIntake(value)),
      triage: (words) => track(inner.triage(words)),
      checkServiceArea: (address) => track(inner.checkServiceArea(address).then((result) => {
        if (result) ready.push({ tool: "check_service_area", arguments: { address }, result });
        return result;
      })),
      callerId: () => track(inner.callerId()),
      raiseSafetyAlert: (problem) => track(inner.raiseSafetyAlert!(problem)),
    };
    const facts = conductorFacts(this.deps.store, call.providerCallId);
    const messenger: ConductorMessenger = {
      addSystemMessage: async (_callId, content) => { entry.notes.push(content); return "sent"; },
      // The forced "Hello?" and the caller-goodbye cue: the pipeline takes its own turns.
      addCallerNote: async () => "sent",
      hangUp: async () => { entry.hangUp = true; return "sent"; },
    };
    let owner: string | null = null;
    void this.deps.ownerName?.(call.tenantId).then((name) => { owner = name; }, () => undefined);
    const conductor = new CallConductor({
      callControlId: call.providerCallId,
      tenantId: call.tenantId,
      config,
      messenger,
      scheduler: noTimers,
      loadFacts: () => track(facts()),
      recorder,
      questions: conductorQuestions(call, config),
      // Voice v5: the pipeline's captures (a name in passing, the preferred visit time); never the shop's or owner's name.
      pipeline: { notCallerNames: () => [config.businessName, owner ?? ""].filter(Boolean) },
      ...(this.deps.log ? { log: this.deps.log } : {}),
    });
    const announced = call.emergency?.emergency ? call.emergency.severity : "routine";
    entry = { conductor, notes: [], hangUp: false, pending, queue: Promise.resolve(), usedAt: this.#now(), announced, ready, times: { state: "idle", failures: 0, promise: null } };
    this.#calls.set(call.providerCallId, entry);
    return entry;
  }

  #prune(): void {
    const cutoff = this.#now() - IDLE_TTL_MS;
    for (const [id, entry] of this.#calls) if (entry.usedAt < cutoff) this.end(id);
    while (this.#calls.size >= MAX_CONDUCTORS) {
      const oldest = [...this.#calls.entries()].sort((left, right) => left[1].usedAt - right[1].usedAt)[0];
      if (!oldest) break;
      this.end(oldest[0]);
    }
  }

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function capitalized(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
