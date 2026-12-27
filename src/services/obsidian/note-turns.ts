/**
 * @fileoverview The per-path queue that runs this server's writing calls one
 * at a time per note. A call takes the turn of every path it writes, in one
 * step, before the read its write is based on, and holds it through its last
 * read; a call on a different note never waits for it. Paths are compared by
 * `pathIdentity`, so the spellings of a name that it joins share a turn.
 *
 * Process-local: it orders the calls of this server only. A write from Obsidian
 * itself, a sync client, or another server is caught by the conditional `PUT`
 * in `ObsidianService.editNote`, on the plugin versions that support one.
 * @module services/obsidian/note-turns
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { pathIdentity } from './path-policy.js';

/**
 * The least of its budget a call that had to wait must have left to start work,
 * in ms. Calls made together run out together, so the next in line often gets
 * its turn just as its own time ends. It would then be cut off inside its first
 * request, and that error can't say that nothing was written.
 */
const MIN_TURN_MS = 250;

/** How long a call may wait for its turn, and what it fails with when that runs out. */
export interface TurnBudget {
  /** The error a call fails with when its budget ends while it waits. */
  expired(): Error;
  /** What is left of the call's budget, in ms, read when a wait starts and when it ends. */
  remainingMs(ctx: Context): number;
}

export class NoteTurns {
  readonly #budget: TurnBudget;

  /** Rejects the calls still waiting, once `dispose` has run. */
  readonly #disposed = new AbortController();

  /** The paths each call holds right now, so a write inside a held turn runs in it. */
  readonly #held = new WeakMap<Context, ReadonlySet<string>>();

  /** Per path, a promise that settles once every call queued on it so far is done with it. */
  readonly #tails = new Map<string, Promise<void>>();

  constructor(budget: TurnBudget) {
    this.#budget = budget;
  }

  /** Paths with a call holding or waiting for their turn. */
  get size(): number {
    return this.#tails.size;
  }

  /**
   * Run `work` holding the turn of every path in `paths`, after the calls ahead
   * on any of them. Pass every path the call writes at once: all are queued in
   * one synchronous step, so two calls that take the same paths in opposite
   * order cannot wait on each other.
   *
   * A nested call on the same `ctx` runs in the turn already held. One that
   * asks for a path outside it throws, since waiting while holding a turn is
   * the deadlock taking them together rules out.
   *
   * Rejects as soon as `ctx` is cancelled, its budget ends, or the service
   * closes while it waits, and when its turn comes with under `MIN_TURN_MS` of
   * the budget left; `work` has not run then. The calls behind it still wait
   * for the ones ahead of it.
   */
  async run<T>(ctx: Context, paths: readonly string[], work: () => Promise<T>): Promise<T> {
    const keys = new Set(paths.map(pathIdentity));
    const held = this.#held.get(ctx);
    if (held !== undefined) {
      if (keys.isSubsetOf(held)) return work();
      throw new Error('A call that holds a turn cannot take another path: take them all at once.');
    }

    const ahead = [...keys].flatMap((key) => this.#tails.get(key) ?? []);
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    // Built on the calls ahead as well, so a waiter that gives up never lets the next call past them.
    const tail: Promise<void> = Promise.all([...ahead, finished]).then(() => {
      for (const key of keys) if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    for (const key of keys) this.#tails.set(key, tail);

    try {
      if (ahead.length > 0) await this.#wait(ctx, ahead);
      this.#held.set(ctx, keys);
      try {
        return await work();
      } finally {
        this.#held.delete(ctx);
      }
    } finally {
      finish();
    }
  }

  /** Reject every waiting call, and every later one that would wait. Turns already held run to their end. */
  dispose(): void {
    this.#disposed.abort(
      requestCancelled(
        'The server is shutting down. This call was still waiting: nothing was sent.',
      ),
    );
  }

  async #wait(ctx: Context, ahead: readonly Promise<void>[]): Promise<void> {
    const { promise: givenUp, reject: giveUp } = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => giveUp(this.#budget.expired()),
      Math.max(0, this.#budget.remainingMs(ctx)),
    );
    const signals = [ctx.signal, this.#disposed.signal];
    const onAbort = () => giveUp(signals.find((signal) => signal.aborted)?.reason);
    for (const signal of signals) signal.addEventListener('abort', onAbort);
    if (signals.some((signal) => signal.aborted)) onAbort();
    try {
      await Promise.race([Promise.all(ahead), givenUp]);
    } finally {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', onAbort);
    }
    if (this.#budget.remainingMs(ctx) < MIN_TURN_MS) throw this.#budget.expired();
  }
}
