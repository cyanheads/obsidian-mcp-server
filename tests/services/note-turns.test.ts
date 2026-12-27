/**
 * @fileoverview Unit tests for `NoteTurns`, the per-path queue writing calls
 * run in. Every call here is held open by a gate the test releases, so an
 * order is asserted from what has started and finished, never from a delay.
 * @module tests/services/note-turns.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoteTurns } from '@/services/obsidian/note-turns.js';

const EXPIRED = new Error('budget ended');

function makeTurns(remainingMs: (ctx: Context) => number = () => 45_000): NoteTurns {
  return new NoteTurns({ expired: () => EXPIRED, remainingMs });
}

/** Let every promise already settled run its reactions. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Queue calls that log `name+` when their turn starts and `name-` when `release(name)` ends it. */
function recorder(turns: NoteTurns) {
  const log: string[] = [];
  const gates = new Map<string, () => void>();
  return {
    log,
    call(name: string, paths: string[], signal?: AbortSignal): Promise<string> {
      const ctx = createMockContext(signal ? { signal } : {});
      const { promise: gate, resolve } = Promise.withResolvers<void>();
      gates.set(name, resolve);
      return turns.run(ctx, paths, async () => {
        log.push(`${name}+`);
        await gate;
        log.push(`${name}-`);
        return name;
      });
    },
    async release(name: string): Promise<void> {
      gates.get(name)?.();
      await settle();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('NoteTurns — one call at a time per path', () => {
  it('runs calls on one path in the order they were made, and returns what each returns', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const all = Promise.all([call('a', ['N.md']), call('b', ['N.md']), call('c', ['N.md'])]);
    await settle();
    expect(log).toEqual(['a+']);
    await release('a');
    expect(log).toEqual(['a+', 'a-', 'b+']);
    await release('b');
    await release('c');
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
    expect(await all).toEqual(['a', 'b', 'c']);
    expect(turns.size).toBe(0);
  });

  it.each([
    ['letter case', 'Notes/Plan.md', 'NOTES/plan.md'],
    ['full case folding', 'Stra\u00dfe.md', 'STRASSE.md'],
    ['composed and decomposed accents', 'caf\u00e9.md', 'cafe\u0301.md'],
    ['doubled, leading, and back slashes', '/a//b.md', 'a\\b.md'],
    ['a no-break space', 'a\u00a0b.md', 'a b.md'],
  ])('two spellings of one file share a turn: %s', async (_label, first, second) => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const all = Promise.all([call('a', [first]), call('b', [second])]);
    await settle();
    expect(log).toEqual(['a+']);
    expect(turns.size).toBe(1);
    await release('a');
    await release('b');
    await all;
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-']);
  });

  it('runs calls on different paths side by side', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const all = Promise.all([call('a', ['A.md']), call('b', ['B.md'])]);
    await settle();
    expect(log).toEqual(['a+', 'b+']);
    await release('b');
    expect(log).toEqual(['a+', 'b+', 'b-']);
    await release('a');
    await all;
  });

  it('gives the next call its turn when a call fails, and passes the failure on', async () => {
    const turns = makeTurns();
    const failure = new Error('upstream refused');
    const failed = turns.run(createMockContext(), ['N.md'], () => Promise.reject(failure));
    const next = turns.run(createMockContext(), ['N.md'], async () => 'ran');
    await expect(failed).rejects.toBe(failure);
    expect(await next).toBe('ran');
    await settle();
    expect(turns.size).toBe(0);
  });
});

describe('NoteTurns — several paths in one turn', () => {
  it('two calls that take the same paths in opposite order both finish, one after the other', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const all = Promise.all([call('a', ['P.md', 'Q.md']), call('b', ['Q.md', 'P.md'])]);
    await settle();
    expect(log).toEqual(['a+']);
    await release('a');
    await release('b');
    expect(await all).toEqual(['a', 'b']);
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-']);
    expect(turns.size).toBe(0);
  });

  it('waits for the calls ahead on every one of its paths, and holds back calls on any', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const all = Promise.all([
      call('p', ['P.md']),
      call('q', ['Q.md']),
      call('both', ['P.md', 'Q.md']),
      call('q2', ['Q.md']),
    ]);
    await settle();
    await release('p');
    expect(log).toEqual(['p+', 'q+', 'p-']);
    await release('q');
    expect(log).toEqual(['p+', 'q+', 'p-', 'q-', 'both+']);
    await release('both');
    await release('q2');
    await all;
    expect(log.slice(-3)).toEqual(['both-', 'q2+', 'q2-']);
  });

  it('two spellings of one file in one call are one path', async () => {
    const turns = makeTurns();
    expect(
      await turns.run(createMockContext(), ['Note.md', 'note.md'], async () => turns.size),
    ).toBe(1);
  });
});

describe('NoteTurns — a write inside a held turn', () => {
  it('runs in the turn its context holds, at any depth and in any spelling', async () => {
    const turns = makeTurns();
    const ctx = createMockContext();
    const log: string[] = [];
    await turns.run(ctx, ['A.md', 'B.md'], async () => {
      log.push('outer');
      await turns.run(ctx, ['a.md'], async () => {
        await turns.run(ctx, ['B.md', 'A.md'], async () => {
          log.push('inner');
        });
      });
      log.push('after');
    });
    expect(log).toEqual(['outer', 'inner', 'after']);
    await settle();
    expect(turns.size).toBe(0);
  });

  it('refuses a path outside the held turn rather than waiting for it', async () => {
    const turns = makeTurns();
    const ctx = createMockContext();
    let ran = false;
    await expect(
      turns.run(ctx, ['A.md'], () =>
        turns.run(ctx, ['A.md', 'B.md'], async () => {
          ran = true;
        }),
      ),
    ).rejects.toThrow('take them all at once');
    expect(ran).toBe(false);
    await settle();
    expect(turns.size).toBe(0);
  });

  it('queues again once the held turn is over', async () => {
    const turns = makeTurns();
    const ctx = createMockContext();
    await turns.run(ctx, ['A.md'], async () => {});
    const { log, call, release } = recorder(turns);
    const other = call('other', ['A.md']);
    const again = turns.run(ctx, ['A.md'], async () => log.push('again'));
    await settle();
    expect(log).toEqual(['other+']);
    await release('other');
    await Promise.all([other, again]);
    expect(log).toEqual(['other+', 'other-', 'again']);
  });
});

describe('NoteTurns — giving up while waiting', () => {
  it('a cancelled waiter rejects at once with its own reason, and the call behind it still waits', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const caller = new AbortController();
    const a = call('a', ['N.md']);
    const b = call('b', ['N.md'], caller.signal);
    const c = call('c', ['N.md']);
    await settle();
    const reason = new Error('caller left');
    caller.abort(reason);
    await expect(b).rejects.toBe(reason);
    await settle();
    expect(log).toEqual(['a+']);
    await release('a');
    expect(log).toEqual(['a+', 'a-', 'c+']);
    await release('c');
    await Promise.all([a, c]);
    expect(turns.size).toBe(0);
  });

  it('a call cancelled before it asks never runs behind another', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const a = call('a', ['N.md']);
    const reason = new Error('already gone');
    await expect(call('b', ['N.md'], AbortSignal.abort(reason))).rejects.toBe(reason);
    await release('a');
    await a;
    expect(log).toEqual(['a+', 'a-']);
    expect(turns.size).toBe(0);
  });

  it('fails with the budget error at the instant the budget ends, not before', async () => {
    vi.useFakeTimers();
    const turns = makeTurns(() => 1_500);
    const gate = Promise.withResolvers<void>();
    const holder = turns.run(createMockContext(), ['N.md'], () => gate.promise);
    let outcome: unknown = 'waiting';
    let ran = false;
    const waiter = turns
      .run(createMockContext(), ['N.md'], async () => {
        ran = true;
      })
      .catch((err: unknown) => {
        outcome = err;
      });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(outcome).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe(EXPIRED);
    gate.resolve();
    await Promise.all([holder, waiter]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toBe(false);
    expect(turns.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [0, false],
    [249, false],
    [250, true],
  ])('a turn that comes with %i ms of the budget left starts work: %s', async (left, runs) => {
    let remainingMs = 45_000;
    const turns = makeTurns(() => remainingMs);
    const gate = Promise.withResolvers<void>();
    const holder = turns.run(createMockContext(), ['N.md'], () => gate.promise);
    const work = vi.fn(async () => 'done');
    const waiter = turns.run(createMockContext(), ['N.md'], work).catch((err: unknown) => err);
    await settle();
    remainingMs = left;
    gate.resolve();
    await holder;
    expect(await waiter).toBe(runs ? 'done' : EXPIRED);
    expect(work).toHaveBeenCalledTimes(runs ? 1 : 0);
    await settle();
    expect(turns.size).toBe(0);
  });

  it('reads the budget only when it has to wait', async () => {
    const remainingMs = vi.fn(() => 45_000);
    const turns = makeTurns(remainingMs);
    await turns.run(createMockContext(), ['N.md'], async () => {});
    expect(remainingMs).not.toHaveBeenCalled();
  });

  it('dispose rejects the waiting calls and lets the one holding the turn finish', async () => {
    const turns = makeTurns();
    const { log, call, release } = recorder(turns);
    const a = call('a', ['N.md']);
    const b = call('b', ['N.md']);
    await settle();
    turns.dispose();
    await expect(b).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: expect.stringContaining('nothing was sent'),
    });
    await release('a');
    expect(await a).toBe('a');
    expect(log).toEqual(['a+', 'a-']);
    expect(turns.size).toBe(0);
  });
});
