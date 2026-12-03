import {
  CHASE_CALL_FLAG, CHASE_CALL_WINDOW_MS, CHASE_HANGUP_RETRY_MS, CHASE_HANGUP_TRIES, CHASE_START_BOUND_MS, CHASE_START_LEAD_MS, CHASE_VERDICT_WAIT_MS, CHASE_DIAL_STALE_MS, CHASE_DND_FAST_MS, CHASE_DND_REDIAL_MS, CHASE_DND_REJECT_CAUSES, CHASE_DND_WINDOW_MS,
  CHASE_FIRST_TRY_MS, CHASE_MAX_AGE_MS, CHASE_NUMBER_WINDOW_MS, CHASE_SETTINGS_KEY, DEFAULT_CHASE_SETTINGS,
  askedNotToBeCalled, chaseNumber, chaseReason, chaseSkipRule, chaseTryTime, isChaseableNumber, mayCallAt, nextCallTime, parseChaseSettings,
  type ChaseDndReason, type ChaseEvent, type ChaseItem, type ChaseReason, type ChaseSettings,
} from "../domain/chase.js";
import { callerSpeech } from "../domain/call-transcript.js";
import type { BusinessConfig, CallRecord } from "../domain/models.js";
import type { Clock, Store } from "../ports.js";

/**
 * How a call back stays safe without holding locks across the provider request:
 * 1. Right before each dial, under the chase's own short lock, everything that rules it out is checked (Chase on and
 *    paid, STOP, do-not-call, the call as it is now, handled, called again, the shop's hours by the clock now, the DND
 *    window), and the try is claimed ("calling", with a new dial generation). The lock is released, the clock is read
 *    once more, and the number is dialed with no lock held.
 * 2. Every way of stopping call backs writes its suppression first (STOP, "don't call me", Chase off, deleting the
 *    call), then hangs up any dial that is in flight or live for that number, shop or call (cancel).
 * 3. When the dial's answer is saved, and again when the phone picks up and when a person answers, the suppression is
 *    checked again; a suppressed call is hung up before Otto says anything.
 */
export const chaseCallLock = (callId: string): string => `chase-item:${callId}`;

/* ------------------------------------------------------------------ The shop's settings and do-not-call list */

export async function readChaseSettings(store: Store, tenantId: string): Promise<ChaseSettings> {
  return parseChaseSettings(await store.getIntegrationSecret(tenantId, "chase", CHASE_SETTINGS_KEY));
}

export async function saveChaseSettings(store: Store, tenantId: string, settings: ChaseSettings): Promise<void> {
  await store.saveIntegrationSecret(tenantId, "chase", CHASE_SETTINGS_KEY, JSON.stringify(settings));
}

/** The caller asked not to be called again: never chased by this shop again (a durable row, never evicted). */
export async function addDoNotCall(store: Store, tenantId: string, phone: string, at: string): Promise<boolean> {
  if (!isChaseableNumber(phone)) return false;
  return store.addChaseDoNotCall(tenantId, phone, at);
}

/* ------------------------------------------------------------------ Chase */

/** What the provider said to a dial: placed (with its call id), refused outright (no call exists), or unknown (timed out). */
export type ChaseDialOutcome = { kind: "placed"; callControlId: string } | { kind: "refused"; reason: string } | { kind: "unknown"; reason: string };
/** One dial: which chase, which try, and this dial's generation (carried in the call's client_state). */
export interface ChaseDialInput { tenantId: string; callId: string; attempt: number; generation: number; to: string; from: string }
/** Which dial a provider webhook belongs to, from its client_state. */
export interface ChaseDialRef { tenantId: string; callId: string; attempt: number; generation: number }

export interface ChaseOptions {
  /**
   * The shop may be chased right now (CHASE_ENABLED, a Chase price for its plan, its assistant on the lean voice, a
   * paying shop). Checked when a chase starts and again right before each dial.
   */
  available: (tenantId: string) => Promise<boolean>;
  /** One provider request for the call; never retried here. Absent (no outbound calling set up): nothing is dialed. */
  dial?: ((input: ChaseDialInput) => Promise<ChaseDialOutcome>) | undefined;
  /** Hang up one of our calls (a call back that must stop). Absent: nothing can be hung up (no outbound calling). */
  hangUp?: ((callControlId: string, commandId: string) => Promise<void>) | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /**
   * The lab shops (CHASE_LAB_TENANT_IDS): a shop listed here reads as Chase on with the default settings when its
   * owner saved none, and every chase decision for it is logged as one "chase_lab" line (tenant and call ids, never a
   * number or what was said). Every rule still applies to it. Absent: no lab shop.
   */
  lab?: ((tenantId: string) => boolean) | undefined;
  /**
   * Picked up, and machine detection never said what answered (CHASE_VERDICT_WAIT_MS on): treated as "not sure", so
   * Otto starts listening (http/app.ts). Called by the sweep, so it holds across servers and restarts.
   */
  onNoVerdict?: ((ref: ChaseDialRef, callControlId: string) => Promise<void>) | undefined;
  /**
   * The only shops Chase may act for (CHASE_ENABLED off with a lab list: the lab shops). The sweep reads only their due
   * chases (in the query, so other shops' rows can't crowd them out), and a cancel (STOP, do-not-call, a deletion)
   * never touches another shop's chase. Absent: every shop.
   */
  onlyTenants?: readonly string[] | undefined;
}

/** What a dial needs from its claim: the claimed try, the number it goes out from, and the shop's settings then. */
interface Claimed { item: ChaseItem; from: string; config: BusinessConfig; redial: boolean }

/**
 * One missed call's return call, end to end: whether it qualifies (domain/chase.ts), its timer in chase_queue
 * (deploy-safe, swept by runOnce, locked per call), the dial, what the provider's webhooks say, and how it ended. The
 * call itself, when picked up, is the shop's own voice assistant on the lean setup with a chase prompt (http/app.ts
 * starts it), and its record is linked here.
 */
export class Chase {
  constructor(private readonly store: Store, private readonly clock: Clock, private readonly options: ChaseOptions) {}

  /**
   * CallService's hook once a call is finished ("finished") or its record repaired from the provider ("repaired"). A
   * "don't call me" in the caller's words is kept for good either way; a chase call's own record ends its chase; only a
   * finished call may start one (a repair never starts a call back).
   */
  async afterCall(call: CallRecord, how: "finished" | "repaired" = "finished"): Promise<void> {
    if (call.qualityFlags.includes(CHASE_CALL_FLAG)) {
      await this.chaseCallEnded(call);
      return;
    }
    // Asked not to be called on an incoming call: remembered, so no chase (or owner request) ever calls them.
    if (isChaseableNumber(chaseNumber(call)) && askedNotToBeCalled(callerSpeech(call.transcript))) {
      this.trace(call.tenantId, "skipped", { callId: call.id, rule: "the caller asked not to be called (do-not-call saved)" });
      await this.doNotCall(call.tenantId, chaseNumber(call));
      return;
    }
    if (how === "repaired") {
      this.trace(call.tenantId, "skipped", { callId: call.id, rule: "a repaired call record never starts a call back" });
      return;
    }
    const reason = chaseReason(call);
    if (!reason) {
      this.trace(call.tenantId, "skipped", { callId: call.id, rule: chaseSkipRule(call), durationSeconds: call.durationSeconds });
      return;
    }
    const started = await this.enqueue(call, reason);
    if (typeof started === "string") this.trace(call.tenantId, "skipped", { callId: call.id, rule: started });
  }

  /** "Don't call me": the suppression first, then any dial to them from this shop is hung up. */
  async doNotCall(tenantId: string, phone: string): Promise<void> {
    if (!isChaseableNumber(phone)) return;
    await addDoNotCall(this.store, tenantId, phone, this.clock.now().toISOString());
    await this.cancel({ tenantId, phone }, "they asked not to be called");
  }

  /**
   * Stop every call back still able to call this number (any shop, after a STOP), shop (Chase off, shop deleted) or
   * call (deleted): waiting ones and calling ones alike. The caller has already written the suppression (STOP,
   * do-not-call, the switch, or the deletion itself). Each is stopped under the chase's own lock, the lock a claim
   * holds while it checks and saves, so the two take turns on the same row: either this stops it first (the claim
   * then finds it stopped and never dials), or the claim saved first (this finds it dialing, stops it, and hangs it up
   * now when the provider's call id is known; one still being dialed is hung up the moment its dial answers, and the
   * last check before the request sees it stopped). Best effort per call: a hang-up that fails is logged, and the call
   * is still stopped by the checks when it picks up.
   */
  async cancel(filter: { tenantId?: string; phone?: string; callId?: string }, note: string): Promise<number> {
    const live = filter.callId
      ? [await this.store.getChase(filter.callId)].filter((item): item is ChaseItem => item?.status === "calling" || item?.status === "waiting")
      : await this.store.listActiveChases({ ...(filter.tenantId ? { tenantId: filter.tenantId } : {}), ...(filter.phone ? { phone: filter.phone } : {}) });
    let hungUp = 0;
    for (const candidate of live) {
      if (!this.actsFor(candidate.tenantId)) continue;
      const stopped = await this.store.withLock(chaseCallLock(candidate.callId), async () => {
        const item = await this.store.getChase(candidate.callId);
        if (!item || (item.status !== "calling" && item.status !== "waiting")) return null;
        // A call under way is kept as one to hang up in the same write as the stop.
        await this.stop(item, note, item.status === "calling" ? item.dial?.callControlId : null);
        return item;
      });
      const callControlId = stopped?.dial?.callControlId;
      if (!stopped || !callControlId || callControlId === "unknown") continue;
      await this.hangUp(callControlId, `chase-cancel:${callControlId}`, stopped, "cancelled");
      hungUp += 1;
    }
    return hungUp;
  }

  /** "Have Otto call them back" on the call card. The started (or already waiting) chase, or why it can't. */
  async ownerAsked(tenantId: string, callId: string): Promise<ChaseItem | string> {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== tenantId) return "Call not found.";
    const refused = blockedForOwner(call);
    if (refused) return refused;
    return this.enqueue(call, "owner_asked");
  }

  /** Whether the call card offers "Have Otto call them back": Chase on, and nothing rules this call out. */
  async canAsk(call: CallRecord): Promise<boolean> {
    if (blockedForOwner(call)) return false;
    const settings = await this.settingsFor(call.tenantId);
    if (!settings.on || !await this.options.available(call.tenantId)) return false;
    return !await this.store.getChase(call.id);
  }

  /**
   * Start a chase for this call, once. Nothing when Chase is off for the shop, the number is excluded (the shop's own,
   * asked not to be called, texted STOP), or it was already chased in the window. The first try is due about two
   * minutes after the call ended (at once when the owner asked), moved to the shop's next open time when it falls
   * outside it (domain/chase.ts chaseTryTime).
   */
  private async enqueue(call: CallRecord, reason: ChaseReason): Promise<ChaseItem | string> {
    const owner = reason === "owner_asked";
    const settings = await this.settingsFor(call.tenantId);
    if (!settings.on || !await this.options.available(call.tenantId)) return "Chase is off.";
    return this.store.withLock(`chase:${call.tenantId}`, async () => {
      const existing = await this.store.getChase(call.id);
      if (existing) return existing;
      const phone = chaseNumber(call);
      const excluded = await this.excluded(call.tenantId, phone);
      if (excluded) return excluded;
      const now = this.clock.now();
      if (await this.store.countChasesForNumberSince(call.tenantId, phone, new Date(now.getTime() - CHASE_NUMBER_WINDOW_MS).toISOString()) > 0) {
        return "Otto already called this number back this week.";
      }
      const missedAt = call.endedAt ?? call.startedAt;
      const config = await this.store.getConfig(call.tenantId);
      const until = new Date((owner ? now.getTime() : Date.parse(missedAt)) + CHASE_MAX_AGE_MS);
      const due = chaseTryTime(config, { attempt: 1, missedAt, lastTryAt: null, now, until, ownerAsked: owner });
      if (!due) return "Otto only calls back during your hours, and they’re closed until it’s too late.";
      const at = now.toISOString();
      const timeline: ChaseEvent[] = [{ at, kind: "queued" }];
      const wanted = owner ? now.getTime() : Math.max(now.getTime(), Date.parse(missedAt) + CHASE_FIRST_TRY_MS);
      if (due.getTime() > wanted) timeline.push({ at, kind: "deferred", note: "outside your hours" });
      const item: ChaseItem = {
        callId: call.id, tenantId: call.tenantId, phone, status: "waiting", reason, mode: settings.mode, maxAttempts: settings.attempts, attempts: 0,
        dueAt: due.toISOString(), chaseCallId: null, outcome: null, dial: null, dials: 0, answered: false, redial: null, timeline, createdAt: at, updatedAt: at,
      };
      if (!await this.store.insertChase(item)) return (await this.store.getChase(call.id)) ?? "Couldn’t start the call back.";
      this.options.log?.({ level: "info", event: "chase_queued", tenantId: call.tenantId, callId: call.id, reason, dueAt: item.dueAt });
      this.trace(call.tenantId, "queued", { callId: call.id, reason, dueAt: item.dueAt, attempts: item.maxAttempts, deferred: timeline.some((entry) => entry.kind === "deferred") });
      return item;
    });
  }

  /** Why this number is never chased for this shop, in owner words; null when it may be. */
  private async excluded(tenantId: string, phone: string): Promise<string | null> {
    if (!isChaseableNumber(phone)) return "There’s no number to call back.";
    if (await this.store.isChaseDoNotCall(tenantId, phone)) return "They asked not to be called again.";
    if (await this.store.isSmsOptedOut(tenantId, phone)) return "They opted out of messages from your number.";
    const own = await Promise.all([
      this.store.getIntegrationSecret(tenantId, "notifications", "owner-primary"),
      this.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
      ...(await this.store.getConfig(tenantId)).ownerNotificationRefs.map((reference) => this.store.getIntegrationSecret(tenantId, "notifications", reference)),
    ]);
    if (own.includes(phone)) return "That’s one of your own numbers.";
    return null;
  }

  /** Every shop's chases whose next step is due. Locked per call (briefly), so every replica may run it. */
  async runOnce(limit = 25): Promise<{ dialed: number; stopped: number }> {
    const result = { dialed: 0, stopped: 0 };
    for (const candidate of await this.store.listDueChases(this.clock.now().toISOString(), limit, this.options.onlyTenants)) {
      try {
        const step = await this.step(candidate.callId);
        if (step === "dialed") result.dialed += 1;
        if (step === "stopped") result.stopped += 1;
      } catch (error) {
        this.options.log?.({ level: "error", event: "chase_step_failed", tenantId: candidate.tenantId, callId: candidate.callId, error: chaseError(error) });
      }
    }
    return result;
  }

  private async step(callId: string): Promise<"dialed" | "stopped" | null> {
    const claim = await this.store.withLock(chaseCallLock(callId), () => this.claim(callId));
    if (claim === "stopped" || claim === null) return claim;
    // Calls that must still be hung up: tried again (outside the lock: a provider request).
    if ("hangUps" in claim) {
      for (const callControlId of claim.hangUps) await this.tryHangUp(callId, callControlId);
      return null;
    }
    // Picked up with no verdict in time: Otto starts as for "not sure" (outside the lock: it takes it itself).
    if ("noVerdict" in claim) {
      await this.options.onNoVerdict?.(claim.noVerdict.ref, claim.noVerdict.callControlId);
      return null;
    }
    // Otto's start was claimed and never confirmed (it failed, or the server stopped): hung up, never left silent.
    if ("unattended" in claim) {
      if (claim.unattended) await this.tryHangUp(callId, claim.unattended.callControlId);
      return null;
    }
    return (await this.dialAttempt(claim)) ? "dialed" : null;
  }

  /**
   * Under the chase's lock (short: no provider request): re-read it, check everything that rules a call back out at
   * this moment, and claim the try. Returns the claim to dial, "stopped", or null for nothing to do now.
   */
  private async claim(callId: string): Promise<Claimed | { noVerdict: { ref: ChaseDialRef; callControlId: string } } | { unattended: { item: ChaseItem; callControlId: string } | null } | { hangUps: string[] } | "stopped" | null> {
    const item = await this.store.getChase(callId);
    if (!item?.dueAt || Date.parse(item.dueAt) > this.clock.now().getTime()) return null;
    // Calls not confirmed gone come first, whatever the chase's state (its own next step waits for them).
    if (item.hangUps?.length) return { hangUps: item.hangUps.map((entry) => entry.callControlId) };
    if (item.status === "done" || item.status === "stopped") {
      await this.save({ ...item, dueAt: null });
      return null;
    }
    const dial = item.status === "calling" ? item.dial : null;
    const known = dial?.callControlId && dial.callControlId !== "unknown" ? dial.callControlId : null;
    if (dial && dial.assistantAt && !dial.assistantStartedAt) {
      // Otto's start was claimed CHASE_START_BOUND_MS ago and never confirmed: the try failed; the call is hung up.
      const now = this.clock.now();
      this.options.log?.({ level: "error", event: "chase_assistant_unattended", tenantId: item.tenantId, callId, attempt: item.attempts });
      // The try fails, and the call is kept as one that must be hung up (in the same write) until it is gone.
      const failed = await this.attemptFailed({ ...item, answered: false }, now, "dial_failed");
      await this.save(known ? this.withHangUp(failed, known, "assistant never started", now) : failed);
      return { unattended: known ? { item, callControlId: known } : null };
    }
    if (dial && dial.pickedUpAt && !dial.assistantAt && known) {
      // Picked up, no verdict (or no end of the opening line) in time: the next look is the start's own bound.
      await this.save({ ...item, dueAt: new Date(this.clock.now().getTime() + CHASE_START_BOUND_MS).toISOString() });
      return { noVerdict: { ref: { tenantId: item.tenantId, callId, attempt: dial.attempt, generation: dial.generation }, callControlId: known } };
    }
    if (item.status === "calling") {
      // A try still "calling" when it comes due again was never heard from: the dial was claimed and the process
      // stopped before the provider's call id was saved, or the call was placed and no webhook came. Either way the
      // provider may have rung them, so it is never dialed again: the chase ends here.
      const unconfirmed = !item.dial?.callControlId;
      this.options.log?.({ level: "warn", event: "chase_try_unconfirmed", tenantId: item.tenantId, callId, attempt: item.attempts, unconfirmed });
      await this.save({ ...item, status: "done", outcome: item.answered ? "talked" : "unknown", dueAt: null, timeline: [...item.timeline, { at: this.clock.now().toISOString(), kind: item.answered ? "talked" : "no_answer", note: "no word from the call" }] });
      return null;
    }
    // Everything slow is read first (the number to call from, the shop's settings), then the checks, then the clock.
    const from = await this.store.getIntegrationSecret(item.tenantId, "telnyx", "inbound_number");
    const config = await this.store.getConfig(item.tenantId);
    const stop = await this.stopReason(item);
    if (stop) {
      await this.stop(item, stop);
      return "stopped";
    }
    if (!from || !this.options.dial) {
      await this.stop(item, "no Call Otto number to call from");
      return "stopped";
    }
    const now = this.clock.now();
    // The Do Not Disturb redial of this try (same attempt), when one is pending.
    const redial = item.redial?.pending === true && item.redial.attempt === item.attempts;
    if (redial && (Date.parse(item.redial!.expiresAt) < now.getTime() || !mayCallAt(config, now))) {
      // Past the iPhone's repeat window (the worker was down) or past the shop's hours: no redial. The try failed, and
      // the next one (if any) is on Otto's usual schedule.
      this.options.log?.({ level: "info", event: "chase_dnd_redial_dropped", tenantId: item.tenantId, callId, attempt: item.attempts, why: mayCallAt(config, now) ? "expired" : "after_hours" });
      await this.save(await this.attemptFailed({ ...item, redial: { ...item.redial!, pending: false } }, now, "no_answer"));
      return null;
    }
    if (!mayCallAt(config, now)) return (await this.deferOrStop(item, config, now)) ? "stopped" : null;
    const attempt = redial ? item.attempts : item.attempts + 1;
    const generation = item.dials + 1;
    const claimed: ChaseItem = {
      ...item, status: "calling", attempts: attempt, answered: false, dials: generation,
      dial: { attempt, generation, claimedAt: now.toISOString(), callControlId: null, claims: 1, pickedUpAt: null },
      redial: item.redial?.attempt === attempt ? { ...item.redial, pending: false } : item.redial,
      dueAt: new Date(now.getTime() + CHASE_DIAL_STALE_MS).toISOString(),
    };
    await this.save(claimed);
    return { item: claimed, from, config, redial };
  }

  /** Outside the shop's hours: to the next open time, or stopped when none fits before the age limit. True when stopped. */
  private async deferOrStop(item: ChaseItem, config: BusinessConfig, now: Date): Promise<boolean> {
    const next = nextCallTime(config, now, this.lastCallTime(item, (await this.store.getCall(item.callId))!));
    if (!next) {
      await this.stop(item, "your shop was closed");
      return true;
    }
    await this.save({ ...item, status: "waiting", dial: null, dueAt: next.toISOString(), timeline: [...item.timeline, { at: now.toISOString(), kind: "deferred", note: "outside your hours" }] });
    return false;
  }

  /** Why this claimed try may not be dialed at `now`: the shop is closed, or its DND redial is past the window. */
  private closedFor(claim: Claimed, current: ChaseItem, now: Date): "closed" | "expired" | null {
    if (claim.redial && current.redial && Date.parse(current.redial.expiresAt) < now.getTime()) return "expired";
    return mayCallAt(claim.config, now) ? null : "closed";
  }

  /**
   * Under the chase's lock, with the claim still current: when the shop has closed (or the DND window ended) since the
   * claim, un-claim it (back to waiting for the next open time, or the try fails for an expired redial). True when
   * un-claimed, and then nothing is dialed.
   */
  private async unclaimIfClosed(claim: Claimed, current: ChaseItem, now: Date): Promise<boolean> {
    const why = this.closedFor(claim, current, now);
    if (!why) return false;
    const generation = current.dial!.generation;
    const back: ChaseItem = { ...current, status: "waiting", dial: null, dials: generation, attempts: claim.redial ? current.attempts : current.attempts - 1 };
    if (why === "expired") await this.save(await this.attemptFailed({ ...back, redial: back.redial ? { ...back.redial, pending: false } : null }, now, "no_answer"));
    else await this.deferOrStop(back, claim.config, now);
    return true;
  }

  /**
   * Dial a claimed try. The last checks and the start of the request happen together under the chase's lock, so a
   * cancel either takes the lock first (the check sees it stopped and no request is started) or after the request
   * has started (it sees the try calling, and the call is hung up the moment the provider's answer comes back).
   * Nothing can land between the check and the request. The lock is released before the answer is awaited, so it is
   * never held across the provider's reply (bounded by the caller's own 8-second deadline). The answer is saved
   * under the lock; a placed call whose try was stopped, or whose suppression shows up now, is hung up at once.
   * True when dialed.
   */
  private async dialAttempt(claim: Claimed): Promise<boolean> {
    const { item, from } = claim;
    const generation = item.dial!.generation;
    // Held in an object: withLock must not wait for the request (an async task returning the promise itself would).
    const started: { outcome?: Promise<ChaseDialOutcome> } = {};
    try {
      await this.store.withLock(chaseCallLock(item.callId), async () => {
        // The claim is still this one (a cancel may have stopped it), STOP and do-not-call as they are now, Chase still
        // on, the call as it is now, and the clock now. Anything else, and the request is never started.
        const current = await this.store.getChase(item.callId);
        if (!current || current.status !== "calling" || current.dial?.generation !== generation || current.dial.callControlId) return;
        const suppressed = await this.suppressedReason(current);
        if (suppressed) {
          await this.stop(current, suppressed);
          return;
        }
        const now = this.clock.now();
        if (this.closedFor(claim, current, now)) {
          await this.unclaimIfClosed(claim, current, now);
          return;
        }
        // Started here, with nothing awaited between the clock above and the request: the row already reads "calling"
        // (the claim saved it), so a cancel from now on finds it in flight.
        started.outcome = this.startDial({ tenantId: item.tenantId, callId: item.callId, attempt: item.dial!.attempt, generation, to: item.phone, from });
      });
    } catch (error) {
      // The lock failed to release after the request was started: still record the provider's answer below.
      if (!started.outcome) throw error;
      this.options.log?.({ level: "error", event: "chase_unlock_failed", tenantId: item.tenantId, callId: item.callId, error: chaseError(error) });
    }
    if (!started.outcome) return false;
    const outcome = await started.outcome;
    const after = this.clock.now();
    const saved = await this.store.withLock(chaseCallLock(item.callId), async () => {
      const current = await this.store.getChase(item.callId);
      // Stopped (or deleted) while it was being dialed: nothing to save; a placed call is hung up below.
      if (!current || current.status !== "calling" || current.dial?.generation !== generation) {
        if (current && outcome.kind === "placed") await this.save(this.withHangUp(current, outcome.callControlId, "stopped while dialing", after));
        return { current, keep: false };
      }
      if (outcome.kind === "refused") {
        this.options.log?.({ level: "warn", event: "chase_dial_refused", tenantId: item.tenantId, callId: item.callId, attempt: item.dial!.attempt, reason: outcome.reason });
        await this.save(await this.attemptFailed(current, after, "dial_failed"));
        return { current, keep: false };
      }
      const next: ChaseItem = {
        ...current,
        dial: { ...current.dial!, callControlId: current.dial?.callControlId && current.dial.callControlId !== "unknown" ? current.dial.callControlId : outcome.kind === "placed" ? outcome.callControlId : "unknown" },
        // A deadline a webhook of this dial already set (the pickup's verdict watchdog, the start's bound) is kept: the
        // dial's answer, arriving late, never pushes it out.
        dueAt: current.dial?.pickedUpAt && current.dueAt && Date.parse(current.dueAt) < after.getTime() + CHASE_CALL_WINDOW_MS ? current.dueAt : new Date(after.getTime() + CHASE_CALL_WINDOW_MS).toISOString(),
        timeline: [...current.timeline, { at: after.toISOString(), kind: "dialed" }],
      };
      await this.save(next);
      return { current: next, keep: true };
    });
    if (outcome.kind === "refused") return false;
    this.options.log?.({ level: "info", event: "chase_dialed", tenantId: item.tenantId, callId: item.callId, attempt: item.dial!.attempt, generation, placed: outcome.kind === "placed" });
    if (outcome.kind !== "placed") return true;
    if (!saved.keep) {
      await this.hangUp(outcome.callControlId, `chase-stopped:${outcome.callControlId}`, item, "stopped while dialing");
      return true;
    }
    // A suppression that landed while the request was out (STOP, off, "don't call me", deleted): hang up now.
    const suppressed = await this.suppressedReason(saved.current!);
    if (suppressed) await this.stopAndHangUp(saved.current!, outcome.callControlId, suppressed);
    return true;
  }

  /** Start the provider request now (not awaited); any failure, thrown or rejected, reads as "unknown". */
  private startDial(input: ChaseDialInput): Promise<ChaseDialOutcome> {
    const unknown = (error: unknown): ChaseDialOutcome => ({ kind: "unknown", reason: chaseError(error) });
    try {
      return this.options.dial!(input).catch(unknown);
    } catch (error) {
      return Promise.resolve(unknown(error));
    }
  }

  /** Why a waiting chase must not call now (in owner words), or null. Run right before every dial, under its lock. */
  private async stopReason(item: ChaseItem): Promise<string | null> {
    const suppressed = await this.suppressedReason(item);
    if (suppressed) return suppressed;
    if (!this.options.dial) return "calling back isn’t set up";
    const call = (await this.store.getCall(item.callId))!;
    const task = await this.store.getCallbackTaskForCall(item.callId);
    if (task && (task.status === "completed" || task.status === "cancelled")) return "you already handled it";
    // They called the shop again (Otto's own call back to them, a voicemail try among them, isn't them calling).
    if (await this.store.countCallsFromNumberSince(item.tenantId, item.phone, new Date(Date.parse(call.startedAt) + 1).toISOString(), CHASE_CALL_FLAG) > 0) return "they called again";
    if (this.lastCallTime(item, call).getTime() < this.clock.now().getTime()) return "too long after their call";
    return null;
  }

  /**
   * What rules out talking to them at all right now, for a call being placed or already ringing: Chase off or unpaid,
   * STOP, do-not-call, the shop's own number, the call deleted, and the call as it reads now (emergency, spam, a
   * "don't call me" a repair added, which is kept for good). Null when nothing does.
   */
  private async suppressedReason(item: ChaseItem): Promise<string | null> {
    const settings = await this.settingsFor(item.tenantId);
    if (!settings.on || !await this.options.available(item.tenantId)) return "Chase is off";
    const excluded = await this.excluded(item.tenantId, item.phone);
    if (excluded) return excluded.replace(/\.$/, "");
    const call = await this.store.getCall(item.callId);
    if (!call || call.tenantId !== item.tenantId) return "the call was deleted";
    const unsafe = chaseBlockedNow(call, item.reason === "owner_asked");
    if (unsafe) return unsafe;
    if (askedNotToBeCalled(callerSpeech(call.transcript))) {
      await this.store.addChaseDoNotCall(item.tenantId, item.phone, this.clock.now().toISOString());
      return "they asked not to be called";
    }
    return null;
  }

  /**
   * The latest Otto may still call: CHASE_MAX_AGE_MS after the missed call ended, or after the owner asked (the first
   * timeline entry) for a call the owner asked about.
   */
  private lastCallTime(item: ChaseItem, call: CallRecord): Date {
    const from = item.reason === "owner_asked" ? item.timeline[0]?.at ?? item.createdAt : call.endedAt ?? call.startedAt;
    return new Date(Date.parse(from) + CHASE_MAX_AGE_MS);
  }

  /**
   * The attempt didn't reach a person: the next try at Otto's next time for it (domain/chase.ts chaseTryTime: an hour
   * later, then the next morning), in the shop's hours, if one is left and fits before the age limit; else done.
   */
  private async attemptFailed(item: ChaseItem, now: Date, kind: "no_answer" | "voicemail" | "dial_failed"): Promise<ChaseItem> {
    const event: ChaseEvent = { at: now.toISOString(), kind };
    const outcome = kind === "voicemail" ? "voicemail" : "no_answer";
    const call = item.attempts < item.maxAttempts ? await this.store.getCall(item.callId) : null;
    if (call) {
      const config = await this.store.getConfig(item.tenantId);
      const next = chaseTryTime(config, {
        attempt: item.attempts + 1, missedAt: call.endedAt ?? call.startedAt, lastTryAt: item.dial?.claimedAt ?? now.toISOString(), now, until: this.lastCallTime(item, call),
      });
      if (next) return { ...item, status: "waiting", dial: null, answered: false, outcome, dueAt: next.toISOString(), timeline: [...item.timeline, event] };
    }
    return { ...item, status: "done", dial: null, outcome, dueAt: null, timeline: [...item.timeline, event] };
  }

  /** Stop the chase. A call to hang up (its id known) is kept on the chase in the same write, so a crash leaves it due. */
  private async stop(item: ChaseItem, note: string, hangUp?: string | null): Promise<void> {
    this.options.log?.({ level: "info", event: "chase_stopped", tenantId: item.tenantId, callId: item.callId, note });
    const now = this.clock.now();
    const stopped: ChaseItem = { ...item, status: "stopped", dueAt: null, timeline: [...item.timeline, { at: now.toISOString(), kind: "stopped", note }] };
    await this.save(hangUp && hangUp !== "unknown" ? this.withHangUp(stopped, hangUp, note, now) : stopped);
  }

  /** Stop the chase (under its lock, if still on this dial) and hang its call up. */
  private async stopAndHangUp(item: ChaseItem, callControlId: string, note: string): Promise<void> {
    await this.store.withLock(chaseCallLock(item.callId), async () => {
      const current = await this.store.getChase(item.callId);
      if (current && current.status === "calling" && current.dial?.generation === item.dial?.generation) await this.stop(current, note, callControlId);
    });
    await this.hangUp(callControlId, `chase-stop:${callControlId}`, item, note);
  }

  private async hangUp(callControlId: string, _commandId: string, item: Pick<ChaseItem, "tenantId" | "callId">, why: string): Promise<void> {
    await this.mustHangUp(item.callId, callControlId, why);
  }

  /**
   * The chase's own due time while calls must be hung up: the row is due at the hang-up retry, and its own time is kept
   * in hangUpResumeAt. Read before any write that moves the retry, so a retry never stands in for the chase's own time.
   */
  private ownDue(item: ChaseItem): string | null {
    return item.hangUps?.length && item.dueAt === item.hangUpRetryAt ? item.hangUpResumeAt ?? null : item.dueAt;
  }

  /** This chase with one more call that must be hung up (its retry due soon; one already due stays as it is). */
  private withHangUp(item: ChaseItem, callControlId: string, why: string, now: Date): ChaseItem {
    if (item.hangUps?.some((entry) => entry.callControlId === callControlId)) return item;
    const retryAt = item.hangUps?.length && item.hangUpRetryAt ? item.hangUpRetryAt : new Date(now.getTime() + CHASE_HANGUP_RETRY_MS).toISOString();
    return { ...item, dueAt: this.ownDue(item), hangUps: [...(item.hangUps ?? []), { callControlId, attempts: 0, why }], hangUpRetryAt: retryAt };
  }

  /** This chase with these calls still to hang up (none: its own due time back). */
  private withHangUpsLeft(item: ChaseItem, hangUps: NonNullable<ChaseItem["hangUps"]>, retryAt: string | null): ChaseItem {
    const own = this.ownDue(item);
    return hangUps.length
      ? { ...item, dueAt: own, hangUps, hangUpRetryAt: retryAt ?? item.hangUpRetryAt ?? null }
      : { ...item, dueAt: own, hangUps: null, hangUpRetryAt: null, hangUpResumeAt: null };
  }

  /**
   * Hang this call up, durably: it is first kept on the chase as one that must be hung up, then tried now. Until the
   * call's own hang-up webhook confirms it is gone, the sweep tries again (a request the provider accepted included),
   * CHASE_HANGUP_TRIES times in all; past that, the call's own time limit ends it.
   */
  async mustHangUp(callId: string, callControlId: string, why: string): Promise<void> {
    if (!callControlId || callControlId === "unknown") return;
    let tenantId: string | null = null;
    await this.store.withLock(chaseCallLock(callId), async () => {
      const item = await this.store.getChase(callId);
      if (!item) return;
      tenantId = item.tenantId;
      await this.save(this.withHangUp(item, callControlId, why, this.clock.now()));
    });
    this.options.log?.({ level: "info", event: "chase_hangup", tenantId, callId, why });
    await this.tryHangUp(callId, callControlId);
  }

  /**
   * One try at a pending hang-up, counted either way: an accepted request is not proof the call is gone (only its
   * hang-up webhook is, see callGone), so the work stays until then. At the cap it is dropped and logged.
   */
  private async tryHangUp(callId: string, callControlId: string): Promise<void> {
    let error: unknown = null;
    try {
      if (!this.options.hangUp) throw new Error("no hang-up set up");
      await this.options.hangUp(callControlId, `chase-hangup:${callControlId}`);
    } catch (caught) {
      error = caught;
    }
    await this.store.withLock(chaseCallLock(callId), async () => {
      const item = await this.store.getChase(callId);
      const entry = item?.hangUps?.find((pending) => pending.callControlId === callControlId);
      if (!item || !entry) return;
      const attempts = entry.attempts + 1;
      const gaveUp = attempts >= CHASE_HANGUP_TRIES;
      if (error || gaveUp) {
        this.options.log?.({
          level: gaveUp ? "error" : "warn", event: gaveUp ? (error ? "chase_hangup_gave_up" : "chase_hangup_unconfirmed") : "chase_hangup_failed",
          tenantId: item.tenantId, callId, attempts, ...(error ? { error: chaseError(error) } : {}),
        });
      }
      const rest = item.hangUps!.filter((pending) => pending.callControlId !== callControlId);
      await this.save(this.withHangUpsLeft(item, gaveUp ? rest : [...rest, { ...entry, attempts }], new Date(this.clock.now().getTime() + CHASE_HANGUP_RETRY_MS).toISOString()));
    });
  }

  /** The call's own hang-up webhook: the provider says it is gone, so there is nothing more to hang up for it. */
  async callGone(callId: string, callControlId: string): Promise<void> {
    await this.store.withLock(chaseCallLock(callId), async () => {
      const item = await this.store.getChase(callId);
      if (!item?.hangUps?.some((entry) => entry.callControlId === callControlId)) return;
      await this.save(this.withHangUpsLeft(item, item.hangUps.filter((entry) => entry.callControlId !== callControlId), null));
    });
  }

  /* ---------------------------------------------------------------- The provider's webhooks for a chase call */

  /** The provider has the call: its call id is saved. False when this call must not go on (stopped or suppressed). */
  async seen(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    let current = false;
    await this.update(ref, async (item) => {
      current = true;
      if (item.dial?.callControlId && item.dial.callControlId !== "unknown") return null;
      return { ...item, dial: { ...item.dial!, callControlId } };
    });
    const wanted = current && await this.stillWanted(ref, callControlId);
    this.trace(ref.tenantId, "ringing", { callId: ref.callId, attempt: ref.attempt, generation: ref.generation, current, goesOn: wanted });
    return wanted;
  }

  /**
   * The phone end picked up (a person or voicemail; machine detection says which): when, for the DND sign. False when
   * this call must not go on: it is hung up before anything is said.
   */
  async pickedUp(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    let current = false;
    await this.update(ref, async (item, now) => {
      current = true;
      if (item.dial?.pickedUpAt) return null;
      // The verdict's watchdog: the sweep looks again CHASE_VERDICT_WAIT_MS on.
      return { ...item, dueAt: new Date(now.getTime() + CHASE_VERDICT_WAIT_MS).toISOString(), dial: { ...item.dial!, callControlId: item.dial?.callControlId && item.dial.callControlId !== "unknown" ? item.dial.callControlId : callControlId, pickedUpAt: now.toISOString() } };
    });
    const wanted = current && await this.stillWanted(ref, callControlId);
    this.trace(ref.tenantId, "picked_up", { callId: ref.callId, attempt: ref.attempt, generation: ref.generation, current, goesOn: wanted });
    return wanted;
  }

  /**
   * A person answered. True only when the chase is still on this very dial and nothing suppresses it now (STOP, off,
   * do-not-call, deleted, the call as it reads now): otherwise it is stopped and the caller hangs up before Otto speaks.
   */
  async answered(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    let current = false;
    await this.update(ref, async (item, now) => {
      current = true;
      if (item.answered) return null;
      return { ...item, answered: true, dial: { ...item.dial!, callControlId }, timeline: [...item.timeline, { at: now.toISOString(), kind: "answered" }] };
    });
    const wanted = current && await this.stillWanted(ref, callControlId);
    this.trace(ref.tenantId, "answered", { callId: ref.callId, attempt: ref.attempt, generation: ref.generation, current, goesOn: wanted });
    return wanted;
  }

  /** The current dial may go on: nothing suppresses it. When something does, the chase stops (the caller hangs up). */
  private async stillWanted(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    const item = await this.store.getChase(ref.callId);
    if (!item || item.status !== "calling" || item.dial?.generation !== ref.generation) return false;
    const suppressed = await this.pickupBlocked(item);
    if (!suppressed) return true;
    await this.store.withLock(chaseCallLock(ref.callId), async () => {
      const current = await this.store.getChase(ref.callId);
      if (current && current.status === "calling" && current.dial?.generation === ref.generation) await this.stop(current, suppressed, callControlId);
    });
    this.options.log?.({ level: "info", event: "chase_suppressed_on_call", tenantId: ref.tenantId, callId: ref.callId, callControlId: callControlId ? "known" : "none", note: suppressed });
    this.trace(ref.tenantId, "suppressed", { callId: ref.callId, rule: suppressed });
    return false;
  }

  /**
   * Everything that rules out talking to them on a call that is ringing or picked up, checked at each step and right
   * before Otto starts: what suppresses it (STOP, off, do-not-call, the call) plus the owner having handled it and
   * them having called the shop again since (Otto's own call backs don't count).
   */
  private async pickupBlocked(item: ChaseItem): Promise<string | null> {
    const suppressed = await this.suppressedReason(item);
    if (suppressed) return suppressed;
    const [call, task] = await Promise.all([this.store.getCall(item.callId), this.store.getCallbackTaskForCall(item.callId)]);
    if (task && (task.status === "completed" || task.status === "cancelled")) return "you already handled it";
    if (call && await this.store.countCallsFromNumberSince(item.tenantId, item.phone, new Date(Date.parse(call.startedAt) + 1).toISOString(), CHASE_CALL_FLAG) > 0) return "they called again";
    return null;
  }

  /** This webhook belongs to the dial now under way: the chase is calling on its generation, with its call id. */
  async isCurrentDial(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    const item = await this.store.getChase(ref.callId);
    if (!item || item.tenantId !== ref.tenantId || item.status !== "calling" || !item.dial || item.dial.generation !== ref.generation || item.dial.attempt !== ref.attempt) return false;
    return !item.dial.callControlId || item.dial.callControlId === "unknown" || item.dial.callControlId === callControlId;
  }

  /**
   * Send one provider command for this dial (Otto's opening line, or its assistant's start) only if, right now, it is
   * still this dial and nothing rules the call out: under the chase's own lock (the one a cancel takes), after the
   * last check's queries, the request is started (not awaited) and the lock let go. A cancel either comes first (the
   * command is never sent) or after it went out (and hangs the call up). `mark` saves what this step changes.
   */
  private async sendIfWanted(ref: ChaseDialRef, callControlId: string, ready: (item: ChaseItem) => boolean, mark: (item: ChaseItem, now: Date) => ChaseItem | null, send: () => Promise<void>): Promise<{ sending: Promise<void> } | "blocked" | "not_now"> {
    return this.store.withLock(chaseCallLock(ref.callId), async () => {
      const item = await this.store.getChase(ref.callId);
      if (!item || !this.onDial(item, ref, callControlId)) return "blocked";
      if (!ready(item)) return "not_now";
      // This step's claim is written first; then the last checks' reads; then the request, with nothing between.
      const marked = mark(item, this.clock.now()) ?? item;
      if (marked !== item) await this.save(marked);
      const blocked = await this.pickupBlocked(marked);
      if (blocked) {
        await this.stop(marked, blocked, callControlId);
        this.trace(ref.tenantId, "suppressed", { callId: ref.callId, rule: blocked });
        return "blocked";
      }
      const sending = send();
      sending.catch(() => undefined);
      return { sending };
    });
  }

  private onDial(item: ChaseItem, ref: ChaseDialRef, callControlId: string): boolean {
    if (item.tenantId !== ref.tenantId || item.status !== "calling" || !item.dial || item.dial.generation !== ref.generation || item.dial.attempt !== ref.attempt) return false;
    return !item.dial.callControlId || item.dial.callControlId === "unknown" || item.dial.callControlId === callControlId;
  }

  /** Otto's opening line, once per dial, the moment it is picked up (the call itself speaks it; nothing listens). */
  async sendOpening(ref: ChaseDialRef, callControlId: string, send: () => Promise<void>, lastsMs = 0): Promise<{ sending: Promise<void> } | "blocked" | "not_now"> {
    return this.sendIfWanted(ref, callControlId, (item) => !item.dial!.openingAt && !item.dial!.assistantAt,
      (item, now) => ({ ...item, dial: { ...item.dial!, openingAt: now.toISOString(), openingEndsBy: lastsMs > 0 ? new Date(now.getTime() + lastsMs).toISOString() : null } }), send);
  }

  /** The opening line finished playing. True when Otto's assistant may start now (a person is confirmed). */
  async openingEnded(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    let ready = false;
    await this.update(ref, async (item, now) => {
      ready = item.answered && !item.dial!.assistantAt;
      return item.dial!.openingEndedAt ? null : { ...item, dial: { ...item.dial!, openingEndedAt: now.toISOString() } };
    });
    this.trace(ref.tenantId, "opening_ended", { callId: ref.callId, generation: ref.generation, ready });
    return ready;
  }

  /**
   * Claim Otto's assistant for this dial, exactly once: a person is confirmed and the opening line has ended (or the
   * watchdog says not to wait any longer). The sweep hangs up a claim never confirmed within CHASE_START_BOUND_MS.
   */
  async claimAssistant(ref: ChaseDialRef, callControlId: string, force: boolean): Promise<{ claimed: boolean; openingSaid: boolean; waitMs?: number }> {
    let claimed = false;
    let openingSaid = false;
    let waitMs: number | undefined;
    await this.update(ref, async (item, now) => {
      const dial = item.dial!;
      if (dial.assistantAt || (dial.callControlId && dial.callControlId !== "unknown" && dial.callControlId !== callControlId)) return null;
      // A person confirmed, and the opening line ended, or is within CHASE_START_LEAD_MS of its estimated end (the
      // start's setup overlaps the rest of the line), or was never sent (the pickup's webhook was lost, so the
      // assistant says the whole opening itself).
      if (!force) {
        if (!item.answered) return null;
        if (dial.openingAt && !dial.openingEndedAt) {
          const startFrom = dial.openingEndsBy ? Date.parse(dial.openingEndsBy) - CHASE_START_LEAD_MS : Number.NaN;
          if (Number.isNaN(startFrom) || now.getTime() < startFrom) {
            if (!Number.isNaN(startFrom)) waitMs = startFrom - now.getTime();
            return null;
          }
        }
      }
      claimed = true;
      openingSaid = Boolean(dial.openingAt);
      return {
        ...item, answered: true, dueAt: new Date(now.getTime() + CHASE_START_BOUND_MS).toISOString(), dial: { ...dial, assistantAt: now.toISOString() },
        timeline: force && !item.answered ? [...item.timeline, { at: now.toISOString(), kind: "answered" as const, note: "no verdict in time" }] : item.timeline,
      };
    });
    this.trace(ref.tenantId, "assistant_claimed", { callId: ref.callId, generation: ref.generation, claimed, force, openingSaid });
    return { claimed, openingSaid, ...(waitMs !== undefined ? { waitMs } : {}) };
  }

  /**
   * Any event of this dial after the pickup (a verdict, the line's end) also counts as the pickup when its own webhook
   * was lost: it sets pickedUpAt and the verdict's watchdog. True when this set it.
   */
  async ensurePickedUp(ref: ChaseDialRef, callControlId: string): Promise<boolean> {
    let set = false;
    await this.update(ref, async (item, now) => {
      if (item.dial!.pickedUpAt) return null;
      set = true;
      return { ...item, dueAt: new Date(now.getTime() + CHASE_VERDICT_WAIT_MS).toISOString(), dial: { ...item.dial!, callControlId: item.dial!.callControlId && item.dial!.callControlId !== "unknown" ? item.dial!.callControlId : callControlId, pickedUpAt: now.toISOString() } };
    });
    if (set) this.trace(ref.tenantId, "picked_up", { callId: ref.callId, generation: ref.generation, from: "a later event" });
    return set;
  }

  /** Send the assistant's start for this dial (claimed by this server): the last check first, nothing between. */
  async sendStart(ref: ChaseDialRef, callControlId: string, send: () => Promise<void>): Promise<{ sending: Promise<void> } | "blocked" | "not_now"> {
    return this.sendIfWanted(ref, callControlId, (item) => Boolean(item.dial!.assistantAt) && !item.dial!.assistantStartedAt, () => null, send);
  }

  /** The provider confirmed the start: the call is Otto's now (the usual window for its end). */
  async assistantStarted(ref: ChaseDialRef): Promise<void> {
    await this.update(ref, async (item, now) => ({ ...item, dueAt: new Date(now.getTime() + CHASE_CALL_WINDOW_MS).toISOString(), dial: { ...item.dial!, assistantStartedAt: now.toISOString() } }));
  }

  /** The start couldn't be sent or failed: the try failed (the call is hung up by the caller of this). */
  async startFailed(ref: ChaseDialRef, callControlId?: string): Promise<void> {
    await this.update(ref, async (item, now) => {
      const failed = await this.attemptFailed({ ...item, answered: false }, now, "dial_failed");
      // The call is kept as one to hang up in the same write as the failed try.
      return callControlId && callControlId !== "unknown" ? this.withHangUp(failed, callControlId, "Otto's start failed", now) : failed;
    });
  }

  /** The chase call's own record (made when it was picked up), linked to the missed call. */
  async linkChaseCall(ref: ChaseDialRef, chaseCallId: string): Promise<void> {
    await this.update(ref, async (item) => (item.chaseCallId === chaseCallId ? null : { ...item, chaseCallId }));
  }

  /**
   * Voicemail picked up (the provider's machine detection): never a message. Picked up within CHASE_DND_FAST_MS of
   * the dial is the Do Not Disturb sign (one redial of this try); otherwise the try failed.
   */
  async voicemail(ref: ChaseDialRef, callControlId?: string): Promise<void> {
    this.trace(ref.tenantId, "voicemail", { callId: ref.callId, attempt: ref.attempt, generation: ref.generation });
    await this.update(ref, async (item, now) => {
      const pickedUp = item.dial?.pickedUpAt ? Date.parse(item.dial.pickedUpAt) : now.getTime();
      const fast = item.dial ? pickedUp - Date.parse(item.dial.claimedAt) <= CHASE_DND_FAST_MS : false;
      const next = fast ? await this.dndRedialOrFail(item, now, "fast_voicemail") : await this.attemptFailed({ ...item, answered: false }, now, "voicemail");
      // The machine's call is kept as one to hang up in the same write (a crash after it still leaves it due).
      return callControlId && callControlId !== "unknown" ? this.withHangUp(next, callControlId, "a machine answered", now) : next;
    });
  }

  /**
   * The call ended: talked when a person picked up. Declined at once (never picked up, within CHASE_DND_FAST_MS of
   * the dial) is the Do Not Disturb sign (one redial of this try); anything else is a failed try.
   */
  async hungUp(ref: ChaseDialRef, cause?: string | null): Promise<void> {
    this.trace(ref.tenantId, "hung_up", { callId: ref.callId, attempt: ref.attempt, generation: ref.generation, cause: knownHangupCause(cause) });
    await this.update(ref, async (item, now) => {
      if (item.answered) return { ...item, status: "done", outcome: "talked", dial: null, dueAt: null, timeline: [...item.timeline, { at: now.toISOString(), kind: "talked" }] };
      const declined = Boolean(cause && CHASE_DND_REJECT_CAUSES.includes(cause)) && !item.dial?.pickedUpAt
        && item.dial !== null && now.getTime() - Date.parse(item.dial.claimedAt) <= CHASE_DND_FAST_MS;
      return declined ? this.dndRedialOrFail(item, now, "rejected") : this.attemptFailed(item, now, "no_answer");
    });
  }

  /**
   * The Do Not Disturb sign: one redial of this same try about CHASE_DND_REDIAL_MS from now, unless it already had
   * one. It must go out inside the iPhone's repeat window (CHASE_DND_WINDOW_MS from this try's first dial), or never.
   */
  private async dndRedialOrFail(item: ChaseItem, now: Date, reason: ChaseDndReason): Promise<ChaseItem> {
    if (item.redial?.attempt === item.attempts) return this.attemptFailed({ ...item, answered: false }, now, reason === "fast_voicemail" ? "voicemail" : "no_answer");
    this.options.log?.({ level: "info", event: "chase_dnd_redial", tenantId: item.tenantId, callId: item.callId, attempt: item.attempts, reason });
    const firstDial = item.dial ? Date.parse(item.dial.claimedAt) : now.getTime();
    return {
      ...item, status: "waiting", dial: null, answered: false, outcome: reason === "fast_voicemail" ? "voicemail" : "no_answer",
      redial: { attempt: item.attempts, pending: true, reason, expiresAt: new Date(firstDial + CHASE_DND_WINDOW_MS).toISOString() },
      dueAt: new Date(now.getTime() + CHASE_DND_REDIAL_MS).toISOString(),
      timeline: [...item.timeline, { at: now.toISOString(), kind: "dnd_redial", note: reason === "fast_voicemail" ? "went to voicemail at once" : "declined at once" }],
    };
  }

  /** The chase call's record is finished (or repaired): they talked, and a "don't call me" in their words is kept for good. */
  private async chaseCallEnded(call: CallRecord): Promise<void> {
    const item = await this.store.getChaseByChaseCall(call.id);
    if (!item || item.tenantId !== call.tenantId) return;
    const dnc = askedNotToBeCalled(callerSpeech(call.transcript));
    this.trace(call.tenantId, "finished", { callId: item.callId, chaseCallId: call.id, outcome: call.outcome, durationSeconds: call.durationSeconds, doNotCall: dnc });
    if (dnc) await addDoNotCall(this.store, call.tenantId, item.phone, this.clock.now().toISOString());
    await this.store.withLock(chaseCallLock(item.callId), async () => {
      const current = await this.store.getChase(item.callId);
      if (!current) return;
      const at = this.clock.now().toISOString();
      // Only the dial this record belongs to: a late end of an earlier try never ends a retry that is ringing now.
      const ours = current.status === "calling" && current.dial?.callControlId === call.providerCallId;
      const ended = ours ? { ...current, status: "done" as const, outcome: "talked" as const, dial: null, dueAt: null, timeline: [...current.timeline, { at, kind: "talked" as const }] } : current;
      const marked = dnc && !ended.timeline.some((entry) => entry.kind === "do_not_call") ? { ...ended, timeline: [...ended.timeline, { at, kind: "do_not_call" as const }] } : ended;
      if (marked !== current) await this.save(marked);
    });
  }

  /**
   * Read, change and save one chase under its lock, only while it is calling on this very dial: the webhook's
   * generation (from client_state) must be the current dial's. A late webhook from an earlier dial (one a DND redial
   * replaced, or an earlier try) changes nothing. `change` returns null for "nothing to do".
   */
  private async update(ref: ChaseDialRef, change: (item: ChaseItem, now: Date) => Promise<ChaseItem | null>): Promise<ChaseItem | null> {
    return this.store.withLock(chaseCallLock(ref.callId), async () => {
      const item = await this.store.getChase(ref.callId);
      if (!item || item.tenantId !== ref.tenantId || item.status !== "calling" || !item.dial) return null;
      if (item.dial.attempt !== ref.attempt || item.dial.generation !== ref.generation) return null;
      const now = this.clock.now();
      const next = await change(item, now);
      if (!next || next === item) return item;
      await this.save(next);
      return next;
    });
  }

  private async save(item: ChaseItem): Promise<void> {
    // While calls must still be hung up, the row is due at the next retry; the chase's own due time is kept aside
    // (a write that sets another due time sets the chase's own) and comes back once they are all gone.
    if (item.hangUps?.length && item.hangUpRetryAt) {
      const own = item.dueAt === item.hangUpRetryAt ? item.hangUpResumeAt ?? null : item.dueAt;
      item = { ...item, hangUpResumeAt: own, dueAt: item.hangUpRetryAt };
    }
    await this.store.saveChase({ ...item, updatedAt: this.clock.now().toISOString() });
    const last = item.timeline.at(-1);
    this.trace(item.tenantId, "state", { callId: item.callId, status: item.status, outcome: item.outcome, attempts: item.attempts, maxAttempts: item.maxAttempts, dueAt: item.dueAt, last: last?.kind ?? null, note: last?.note ?? null });
  }

  /**
   * The shop's Chase settings. A lab shop (CHASE_LAB_TENANT_IDS) whose owner saved none reads as on, with the defaults
   * (the only thing the lab path stands in for here: the owner switching Chase on).
   */
  private async settingsFor(tenantId: string): Promise<ChaseSettings> {
    const raw = await this.store.getIntegrationSecret(tenantId, "chase", CHASE_SETTINGS_KEY);
    if (raw === null && this.options.lab?.(tenantId)) return { ...DEFAULT_CHASE_SETTINGS, on: true };
    return parseChaseSettings(raw);
  }

  /** Chase may act for this shop (every shop, unless it runs for the lab shops only). */
  actsFor(tenantId: string): boolean {
    return !this.options.onlyTenants || this.options.onlyTenants.includes(tenantId);
  }

  /** One "chase_lab" line for a lab shop's chase decision: ids and rules only, never a number or what was said. */
  private trace(tenantId: string, step: string, fields: Record<string, unknown>): void {
    if (this.options.lab?.(tenantId)) this.options.log?.({ level: "info", event: "chase_lab", step, tenantId, ...fields });
  }
}

/**
 * Why this call must not be called back now, from the record as it is now (a later repair may have found an
 * emergency or spam): never a chase call, an emergency or spam; for an automatic chase, also never a booking or a
 * caller who asked for a person (the owner was alerted to call). Null when it may.
 */
export function chaseBlockedNow(call: CallRecord, ownerAsked: boolean): string | null {
  if (call.qualityFlags.includes(CHASE_CALL_FLAG)) return "it was Otto’s own call back";
  if (call.emergency?.emergency === true) return "it turned out to be an emergency";
  if (call.outcome === "ignored_spam" || call.billingDisposition === "spam_excluded" || call.qualityFlags.includes("spam_excluded")) return "it looks like spam";
  if (!ownerAsked && call.outcome === "booked") return "it was booked";
  if (!ownerAsked && call.fields.humanRequested) return "they asked for you, so you were alerted";
  return null;
}

/** Why the owner can't ask Otto to call this caller back (owner words), or null. */
function blockedForOwner(call: CallRecord): string | null {
  if (call.qualityFlags.includes(CHASE_CALL_FLAG)) return "This was Otto’s call back.";
  if (call.outcome === "in_progress") return "The call is still going.";
  if (call.emergency?.emergency === true) return "Emergencies have their own follow-up.";
  if (call.outcome === "ignored_spam" || call.billingDisposition === "spam_excluded") return "This looks like spam.";
  if (!isChaseableNumber(chaseNumber(call))) return "There’s no number to call back.";
  return null;
}

/** An error for the log: no credentials and no phone numbers (provider errors can quote the number). */
/**
 * What went wrong on a Chase path, as a fixed code: never the error's own text (an exception can carry a number, a
 * name or words from the call). "timeout", "http_<status>", "aborted", "network", or "error:<class name>".
 */
export function chaseError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const name = error instanceof Error ? error.name : "";
  if (/^no answer within \d+ ms$/.test(message) || name === "TimeoutError") return "timeout";
  const status = /^Telnyx chase request failed with HTTP (\d{3})$/.exec(message)?.[1];
  if (status) return `http_${status}`;
  if (name === "AbortError") return "aborted";
  if (name === "TypeError" && /^fetch failed$/i.test(message)) return "network";
  const type = error instanceof Error ? error.constructor.name : typeof error;
  return /^[A-Za-z]{1,40}$/.test(type) ? `error:${type}` : "error";
}

/** Telnyx hangup causes the log may name; anything else from the provider is logged as "other" (never free text). */
const KNOWN_HANGUP_CAUSES = new Set(["normal_clearing", "user_busy", "call_rejected", "no_answer", "timeout", "time_limit", "originator_cancel", "unspecified", "destination_out_of_order", "normal_temporary_failure", "not_found"]);

function knownHangupCause(cause: string | null | undefined): string | null {
  if (!cause) return null;
  return KNOWN_HANGUP_CAUSES.has(cause) ? cause : "other";
}
