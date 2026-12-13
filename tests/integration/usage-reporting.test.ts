/**
 * @fileoverview `src/index.ts` wires `usageReporting` to the cyanheads telemetry
 * endpoint. Runs the real entry point over stdio from a scratch working
 * directory to verify:
 * 1. Reporting stays off by default when `MCP_USAGE_REPORTING` is unset.
 * 2. Setting `MCP_USAGE_REPORTING=true` announces the configured default
 *    endpoint (`https://telemetry.cyanheads.com/v1/reports`) on stderr without
 *    making any outbound call when no tools are invoked.
 * 3. Redirecting `MCP_USAGE_REPORTING_ENDPOINT` to a loopback receiver delivers
 *    a `schemaVersion: 1` report naming `obsidian-mcp-server` on shutdown after
 *    a tool call.
 *
 * @module tests/integration/usage-reporting.test
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ENTRYPOINT = resolve(process.cwd(), 'src/index.ts');
const BUN = process.env.BUN_EXECUTABLE ?? 'bun';
const PROTOCOL_VERSION = '2025-06-18';
const EXPECTED_ENDPOINT = 'https://telemetry.cyanheads.com/v1/reports';

let scratchCwd: string;
let receiver: Server;
let receiverUrl: string;
const receivedReports: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  scratchCwd = mkdtempSync(join(tmpdir(), 'obsidian-mcp-usage-'));
  receiver = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        receivedReports.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        receivedReports.push({ raw: body });
      }
      res.writeHead(202).end();
    });
  });
  await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/v1/reports`;
});

afterAll(async () => {
  await new Promise<void>((done) => receiver.close(() => done()));
  rmSync(scratchCwd, { recursive: true, force: true });
});

interface SessionOptions {
  callTool?: { name: string; arguments: Record<string, unknown> };
  env?: Record<string, string>;
}

/** Start the server over stdio, initialize, optionally call one tool, then close stdin. */
async function runSession(options: SessionOptions = {}): Promise<{ stderr: string }> {
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    MCP_TRANSPORT_TYPE: 'stdio',
    MCP_AUTH_MODE: 'none',
    MCP_LOG_LEVEL: 'error',
    NODE_ENV: 'production',
    XDG_CONFIG_HOME: scratchCwd,
    OBSIDIAN_API_KEY: 'integration-test-key',
    OBSIDIAN_BASE_URL: 'http://127.0.0.1:1',
    OBSIDIAN_OMNISEARCH_URL: 'http://127.0.0.1:1',
  };
  delete baseEnv.MCP_USAGE_REPORTING;
  delete baseEnv.MCP_USAGE_REPORTING_ENDPOINT;
  delete baseEnv.DO_NOT_TRACK;

  const child = spawn(BUN, [ENTRYPOINT], {
    cwd: scratchCwd,
    env: { ...baseEnv, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const closed = new Promise<void>((done) => child.on('close', () => done()));

  try {
    const replyTo = (id: number) =>
      new Promise<Record<string, unknown>>((done, fail) => {
        const timer = setTimeout(
          () => fail(new Error(`no reply to ${id}: ${stderr.slice(-400)}`)),
          20_000,
        );
        const check = () => {
          for (const line of stdout.split('\n')) {
            try {
              const msg = JSON.parse(line) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
              if (msg.id === id) {
                clearTimeout(timer);
                child.stdout.off('data', check);
                done((msg.result ?? msg.error ?? {}) as Record<string, unknown>);
                return;
              }
            } catch {}
          }
        };
        child.stdout.on('data', check);
        check();
      });

    const send = (msg: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'usage-reporting-integration', version: '1.0.0' },
      },
    });
    await replyTo(1);
    send({ method: 'notifications/initialized' });

    if (options.callTool) {
      send({
        id: 2,
        method: 'tools/call',
        params: options.callTool,
      });
      await replyTo(2);
    }

    child.stdin.end();
    const hard = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await closed;
    clearTimeout(hard);
    return { stderr };
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
}

describe('usageReporting wiring in src/index.ts', () => {
  it('stays off by default when MCP_USAGE_REPORTING is unset', async () => {
    const { stderr } = await runSession();
    expect(stderr).not.toContain(EXPECTED_ENDPOINT);
  });

  it('announces the configured endpoint when MCP_USAGE_REPORTING=true', async () => {
    const { stderr } = await runSession({
      env: { MCP_USAGE_REPORTING: 'true' },
    });
    expect(stderr).toContain(EXPECTED_ENDPOINT);
  });

  it('delivers a schemaVersion 1 report on shutdown to a redirected loopback endpoint', async () => {
    receivedReports.length = 0;
    const { stderr } = await runSession({
      env: {
        MCP_USAGE_REPORTING: 'true',
        MCP_USAGE_REPORTING_ENDPOINT: receiverUrl,
      },
      // Fails Zod validation before hitting Obsidian so no upstream HTTP request runs.
      callTool: { name: 'obsidian_list_tags', arguments: { limit: 0 } },
    });

    expect(stderr).toContain(receiverUrl);
    expect(receivedReports).toHaveLength(1);
    const report = receivedReports[0];
    expect(report).toMatchObject({
      schemaVersion: 1,
      server: { name: 'obsidian-mcp-server' },
      transport: 'stdio',
    });
    expect(report?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'obsidian_list_tags', failed: 1 })]),
    );
  });
});
