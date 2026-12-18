/**
 * Hold-window capacity for the load harness.
 *
 * The HOLD window is the save loop inside one VU's iteration: the VU answers
 * questions with think time until the window closes, then submits. A save cap
 * smaller than the window can hold ends the loop early, so the VU sits idle for
 * the rest of the run — which is exactly what a soak test must not do: a
 * documented 4-hour soak has to stay active for 4 hours.
 *
 * So the cap is derived from the window and the think time, and an explicit
 * `MAX_SAVES` below that capacity is refused at init instead of silently
 * shortening the scenario. If a run still reaches the cap before its deadline
 * (a think-time implementation that does not sleep), the cycle reports
 * `hold_truncated` as a scenario failure rather than counting as complete.
 *
 * Plain ECMAScript only: imported by k6 (goja) and by the Node tests.
 */

/** Saves a VU can make inside `holdSeconds` when each gap is at least `thinkMinSeconds`. */
export function requiredSaveCapacity(holdSeconds, thinkMinSeconds) {
  const hold = Number(holdSeconds);
  const think = Number(thinkMinSeconds);
  if (!Number.isFinite(hold) || hold <= 0) {
    throw new Error(`HOLD must be a positive number of seconds, got "${holdSeconds}"`);
  }
  if (!Number.isFinite(think) || think < 1) {
    throw new Error(
      `THINK_MIN must be at least 1 second, got "${thinkMinSeconds}": a zero think time is a tight request loop, not a student reading a question`
    );
  }
  // One save at the start of the window, then one per minimum think gap.
  return Math.floor(hold / think) + 1;
}

/**
 * Resolves the save cap for a run.
 *
 * No explicit `MAX_SAVES` means "as many as the window needs" — that is what
 * makes `HOLD=14400 THINK_MIN=15` a real four-hour soak. An explicit cap is
 * accepted only when it is at least the capacity, so the cap can never be the
 * reason a VU leaves the loop early.
 */
export function resolveSaveBudget(input) {
  const options = input || {};
  const capacity = requiredSaveCapacity(options.holdSeconds, options.thinkMinSeconds);
  const raw = options.maxSaves;
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { capacity: capacity, maxSaves: capacity, explicit: false };

  const requested = Number(text);
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error(`MAX_SAVES must be a positive integer, got "${text}"`);
  }
  if (requested < capacity) {
    throw new Error(
      `MAX_SAVES=${requested} would end the hold early: HOLD=${options.holdSeconds}s with THINK_MIN=${options.thinkMinSeconds}s ` +
        `can hold ${capacity} saves. Raise MAX_SAVES to ${capacity} or more (or omit it), or shorten HOLD — ` +
        'a VU that stops answering before its deadline is an idle VU, not a load test'
    );
  }
  return { capacity: capacity, maxSaves: requested, explicit: true };
}
