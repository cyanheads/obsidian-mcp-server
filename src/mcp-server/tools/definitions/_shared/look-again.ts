/**
 * @fileoverview Looking for something a write has just changed. Obsidian's index
 * follows a change by a few milliseconds, sometimes longer, so what a call looks
 * for right after one may take a moment to show.
 * @module mcp-server/tools/definitions/_shared/look-again
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type RequestLimits, sleep } from '@/services/obsidian/obsidian-service.js';

/**
 * How a search ended: `absent` when the last look worked and found nothing,
 * `unknown` when that look failed.
 */
export type Looked<T> =
  { state: 'found'; value: T } | { state: 'absent' } | { state: 'unknown'; failure: unknown };

/**
 * Call `look` until it finds something, for at most `forMs` in all, its requests
 * included. It passes the limits of each request it makes, which are taken
 * anew for each. A look that fails counts as one that found nothing yet, since
 * what it follows is already done. Only the caller's cancellation is thrown.
 */
export async function lookAgain<T>(
  ctx: Context,
  forMs: number,
  look: (limits: () => RequestLimits) => Promise<T | undefined>,
): Promise<Looked<T>> {
  const deadline = Date.now() + forMs;
  /** The last look starts here, which leaves it time for an answer. */
  const lastStart = deadline - forMs / 8;
  const limits = () => ({ retry: false, timeoutMs: deadline - Date.now() });
  for (let waitMs = 10; ; waitMs *= 2) {
    const last = Date.now() >= lastStart;
    let nothing: Looked<T>;
    try {
      const value = await look(limits);
      if (value !== undefined) return { state: 'found', value };
      nothing = { state: 'absent' };
    } catch (failure) {
      if (ctx.signal.aborted) throw failure;
      nothing = { state: 'unknown', failure };
    }
    if (last || Date.now() >= deadline) return nothing;
    await sleep(Math.min(waitMs, Math.max(0, lastStart - Date.now())), ctx.signal);
  }
}
