/**
 * @fileoverview Seam tests for `_shared/limit.ts`: `limitSchema` (clamping vs
 * strict `.max()`), `resolveLimit` (precedence, boundary, over-cap clamping,
 * `ctx.log.info`, `obsidian.limit.clamped` counter), `composeNotices`, and
 * `invalidCursorError`.
 * @module tests/tools/_shared/limit.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  composeNotices,
  invalidCursorError,
  LIMIT_CLAMPED_METRIC,
  limitClampedCounter,
  limitSchema,
  resolveLimit,
} from '@/mcp-server/tools/definitions/_shared/limit.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('limitSchema', () => {
  it('allows values above cap when clampLimits is true and advertises default in JSON Schema', () => {
    const schema = limitSchema({
      defaultLimit: 50,
      cap: 500,
      clampLimits: true,
      description: 'Page size.',
    });

    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse(1)).toBe(1);
    expect(schema.parse(500)).toBe(500);
    expect(schema.parse(501)).toBe(501);
    expect(() => schema.parse(0)).toThrow();
    expect(() => schema.parse(-5)).toThrow();
    expect(() => schema.parse(1.5)).toThrow();

    const json = z.toJSONSchema(z.object({ limit: schema }));
    const limitProp = (json.properties as Record<string, Record<string, unknown>>).limit;
    expect(limitProp?.default).toBe(50);
    expect(limitProp?.minimum).toBe(1);
    expect(limitProp?.maximum).not.toBe(500);
  });

  it('enforces .max(cap) when clampLimits is false while keeping omitted input undefined', () => {
    const schema = limitSchema({
      defaultLimit: 200,
      cap: 10_000,
      clampLimits: false,
      description: 'Page size.',
    });

    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse(1)).toBe(1);
    expect(schema.parse(10_000)).toBe(10_000);
    expect(() => schema.parse(10_001)).toThrow();
    expect(() => schema.parse(0)).toThrow();

    const json = z.toJSONSchema(z.object({ limit: schema }));
    const limitProp = (json.properties as Record<string, Record<string, unknown>>).limit;
    expect(limitProp?.default).toBe(200);
    expect(limitProp?.maximum).toBe(10_000);
  });
});

describe('resolveLimit', () => {
  it('applies precedence: explicit requested > cursorLimit > defaultLimit', () => {
    const ctx = createMockContext();
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    expect(
      resolveLimit({
        requested: undefined,
        cursorLimit: undefined,
        defaultLimit: 50,
        cap: 500,
        toolName: 'obsidian_search_notes',
        ctx,
      }),
    ).toEqual({ requested: 50, applied: 50, clamped: false, notice: undefined });

    expect(
      resolveLimit({
        requested: undefined,
        cursorLimit: 25,
        defaultLimit: 50,
        cap: 500,
        toolName: 'obsidian_search_notes',
        ctx,
      }),
    ).toEqual({ requested: 25, applied: 25, clamped: false, notice: undefined });

    // Explicit override matching the default still beats cursorLimit.
    expect(
      resolveLimit({
        requested: 50,
        cursorLimit: 25,
        defaultLimit: 50,
        cap: 500,
        toolName: 'obsidian_search_notes',
        ctx,
      }),
    ).toEqual({ requested: 50, applied: 50, clamped: false, notice: undefined });

    // Boundary at cap is unclamped.
    expect(
      resolveLimit({
        requested: 500,
        cursorLimit: 25,
        defaultLimit: 50,
        cap: 500,
        toolName: 'obsidian_search_notes',
        ctx,
      }),
    ).toEqual({ requested: 500, applied: 500, clamped: false, notice: undefined });

    expect(counterSpy).not.toHaveBeenCalled();
  });

  it('clamps over-cap requests, logs once via ctx.log.info, and increments obsidian.limit.clamped', () => {
    const ctx = createMockContext();
    const infoSpy = vi.spyOn(ctx.log, 'info');
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    expect(LIMIT_CLAMPED_METRIC).toBe('obsidian.limit.clamped');

    const resolved = resolveLimit({
      requested: 1_234,
      cursorLimit: 25,
      defaultLimit: 50,
      cap: 500,
      toolName: 'obsidian_search_notes',
      ctx,
    });

    expect(resolved).toEqual({
      requested: 1_234,
      applied: 500,
      clamped: true,
      notice: 'Requested `limit` (1234) exceeds the 500 maximum; clamped to 500.',
    });
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(expect.any(String), {
      toolName: 'obsidian_search_notes',
      requested: 1_234,
      applied: 500,
      cap: 500,
    });
    expect(counterSpy).toHaveBeenCalledTimes(1);
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_search_notes' });
  });

  it('clamps an over-cap cursorLimit when requested is omitted', () => {
    const ctx = createMockContext();
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    const resolved = resolveLimit({
      requested: undefined,
      cursorLimit: 20_000,
      defaultLimit: 200,
      cap: 10_000,
      toolName: 'obsidian_list_tags',
      ctx,
    });

    expect(resolved.clamped).toBe(true);
    expect(resolved.applied).toBe(10_000);
    expect(resolved.requested).toBe(20_000);
    expect(resolved.notice).toContain('20000');
    expect(resolved.notice).toContain('10000');
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_list_tags' });
  });
});

describe('composeNotices', () => {
  it('returns undefined when all fragments are empty or omitted', () => {
    expect(composeNotices(undefined, '', undefined)).toBeUndefined();
  });

  it('returns a single fragment untouched and joins multiple fragments with a space', () => {
    expect(composeNotices('Only one.')).toBe('Only one.');
    expect(composeNotices('Clamped.', undefined, 'No matches.')).toBe('Clamped. No matches.');
  });
});

describe('invalidCursorError', () => {
  it('produces InvalidParams with reason invalid_cursor and caps long echoed cursors safely', () => {
    const shortErr = invalidCursorError('bad-cursor', 'wrong tool.');
    expect(shortErr.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(shortErr.data).toMatchObject({
      cursor: 'bad-cursor',
      reason: 'invalid_cursor',
      recovery: { hint: expect.stringContaining('Omit cursor') },
    });

    // Place a surrogate pair straddling index 49/50 so truncation backs up to 49.
    const longWithSurrogate = `${'a'.repeat(49)}😀tail`;
    const longErr = invalidCursorError(longWithSurrogate);
    expect(longErr.data?.cursor).toBe(`${'a'.repeat(49)}...`);
  });
});
