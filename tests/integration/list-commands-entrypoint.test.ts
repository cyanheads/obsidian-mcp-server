/**
 * @fileoverview Entry-point integration tests for obsidian_list_commands:
 * `disabledTool()` gating under `OBSIDIAN_ENABLE_COMMANDS` / `OBSIDIAN_READ_ONLY`
 * and `OBSIDIAN_CLAMP_LIMITS` schema wiring through `src/index.ts` over stdio.
 * Also which path-policy variables withhold obsidian_move_note.
 * @module tests/integration/list-commands-entrypoint.test
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENTRYPOINT = resolve(process.cwd(), 'src/index.ts');
const BUN = process.env.BUN_EXECUTABLE ?? 'bun';

describe('obsidian_list_commands / entry-point disabledTool gating and clampLimits wiring', () => {
  let scratchCwd: string;

  beforeAll(() => {
    scratchCwd = mkdtempSync(join(tmpdir(), 'obsidian-list-commands-gate-'));
  });

  afterAll(() => {
    rmSync(scratchCwd, { recursive: true, force: true });
  });

  /** Spawn the real entry point over stdio and return its `tools/list` entries. */
  async function listToolsFromEntrypoint(
    env: Record<string, string>,
  ): Promise<
    Array<{ name: string; inputSchema?: { properties?: Record<string, Record<string, unknown>> } }>
  > {
    const child = spawn(BUN, [ENTRYPOINT], {
      cwd: scratchCwd,
      env: {
        ...process.env,
        MCP_TRANSPORT_TYPE: 'stdio',
        MCP_LOG_LEVEL: 'error',
        MCP_AUTH_MODE: 'none',
        OBSIDIAN_API_KEY: 'test-key',
        OBSIDIAN_BASE_URL: 'http://127.0.0.1:1',
        OBSIDIAN_OMNISEARCH_URL: 'http://127.0.0.1:1',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = new Map<number, Record<string, unknown>>();
    let buf = '';
    let stderr = '';
    let onMessage: (() => void) | undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { id?: number };
          if (typeof parsed.id === 'number') {
            responses.set(parsed.id, parsed);
            onMessage?.();
          }
        } catch {
          // Ignore non-JSON log lines if any.
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const waitForId = (id: number) =>
      new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const check = () => {
          const hit = responses.get(id);
          if (hit) {
            clearTimeout(timer);
            onMessage = undefined;
            resolveMsg(hit);
          }
        };
        const timer = setTimeout(() => {
          rejectMsg(new Error(`Timed out waiting for JSON-RPC id ${id}. stderr: ${stderr}`));
        }, 20_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (!responses.has(id)) {
            rejectMsg(new Error(`Server exited (${code}) before id ${id}. stderr: ${stderr}`));
          }
        });
        onMessage = check;
        check();
      });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        })}\n`,
      );
      await waitForId(1);
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
      );
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      );
      const listResp = (await waitForId(2)) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, Record<string, unknown>> };
          }>;
        };
      };
      return listResp.result?.tools ?? [];
    } finally {
      const closed = new Promise<void>((resolveClose) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveClose();
          return;
        }
        const timer = setTimeout(resolveClose, 2_000);
        child.once('close', () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
      child.stdin?.end();
      child.kill('SIGTERM');
      await closed;
    }
  }

  it('withholds command tools when OBSIDIAN_ENABLE_COMMANDS=false', async () => {
    const tools = await listToolsFromEntrypoint({
      OBSIDIAN_ENABLE_COMMANDS: 'false',
      OBSIDIAN_READ_ONLY: 'false',
    });
    expect(tools.map((t) => t.name)).not.toContain('obsidian_list_commands');
    expect(tools.map((t) => t.name)).not.toContain('obsidian_execute_command');
  });

  it('withholds command tools when OBSIDIAN_READ_ONLY=true even with commands enabled', async () => {
    const tools = await listToolsFromEntrypoint({
      OBSIDIAN_ENABLE_COMMANDS: 'true',
      OBSIDIAN_READ_ONLY: 'true',
    });
    expect(tools.map((t) => t.name)).not.toContain('obsidian_list_commands');
    expect(tools.map((t) => t.name)).not.toContain('obsidian_execute_command');
  });

  it('wires strict limit schema when OBSIDIAN_CLAMP_LIMITS=false', async () => {
    const tools = await listToolsFromEntrypoint({
      OBSIDIAN_ENABLE_COMMANDS: 'true',
      OBSIDIAN_READ_ONLY: 'false',
      OBSIDIAN_CLAMP_LIMITS: 'false',
    });
    const tool = tools.find((t) => t.name === 'obsidian_list_commands');
    expect(tool).toBeDefined();
    expect(tool?.inputSchema?.properties?.limit?.maximum).toBe(1_000);
    expect(tool?.inputSchema?.properties?.limit?.default).toBe(200);
    expect(tool?.inputSchema?.properties?.cursor?.type).toBe('string');
  });

  it('wires clamped limit schema when OBSIDIAN_CLAMP_LIMITS=true', async () => {
    const tools = await listToolsFromEntrypoint({
      OBSIDIAN_ENABLE_COMMANDS: 'true',
      OBSIDIAN_READ_ONLY: 'false',
      OBSIDIAN_CLAMP_LIMITS: 'true',
    });
    const tool = tools.find((t) => t.name === 'obsidian_list_commands');
    expect(tool).toBeDefined();
    expect(tool?.inputSchema?.properties?.limit?.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(tool?.inputSchema?.properties?.limit?.default).toBe(200);
  });

  const NO_POLICY = {
    OBSIDIAN_READ_ONLY: 'false',
    OBSIDIAN_READ_PATHS: '',
    OBSIDIAN_WRITE_PATHS: '',
    OBSIDIAN_DENY_PATHS: '',
  };

  it('offers obsidian_move_note without a path policy', async () => {
    const tools = await listToolsFromEntrypoint(NO_POLICY);
    expect(tools.map((t) => t.name)).toContain('obsidian_move_note');
  });

  it.each([
    ['OBSIDIAN_READ_ONLY', 'true'],
    ['OBSIDIAN_READ_PATHS', 'work'],
    ['OBSIDIAN_WRITE_PATHS', 'work'],
    ['OBSIDIAN_DENY_PATHS', 'private'],
  ])('withholds obsidian_move_note when %s=%s', async (variable, value) => {
    const names = (await listToolsFromEntrypoint({ ...NO_POLICY, [variable]: value })).map(
      (t) => t.name,
    );
    expect(names).toContain('obsidian_get_note');
    expect(names).not.toContain('obsidian_move_note');
  });
});
