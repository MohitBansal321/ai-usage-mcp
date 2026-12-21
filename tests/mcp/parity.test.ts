import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  assistantLine,
  buildClaudeProjects,
  buildOpenCodeDb,
  tempDir,
} from '../fixtures/build-fixtures.js';

const SERVER = resolve('dist/mcp/server.js');
const CLI = resolve('dist/cli/index.js');

/**
 * The layering invariant from AGENTS.md: `ai-usage stats --today` must return
 * exactly what the `usage_summary` MCP tool returns. If these ever differ, a
 * frontend has grown its own business logic and the layering is broken.
 */
describe('CLI and MCP parity', () => {
  let dir: string;
  let env: Record<string, string>;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    for (const bin of [SERVER, CLI]) {
      if (!existsSync(bin)) throw new Error(`${bin} is missing. Run \`npm run build\` first.`);
    }
    dir = tempDir('parity-');
    const now = Date.now();

    const openCodeDb = buildOpenCodeDb(dir, {
      sessions: [{ id: 'oc-1', parentId: null }],
      messages: [
        {
          id: 'm1',
          sessionId: 'oc-1',
          timeCreated: now - 60_000,
          data: {
            role: 'assistant',
            cost: 0.125,
            modelID: 'big-pickle',
            providerID: 'opencode',
            tokens: { input: 321, output: 45, reasoning: 6, cache: { read: 7000, write: 12 } },
            time: { created: now - 60_000 },
            path: { root: '/work/project-one' },
          },
        },
      ],
    });

    const claudeProjects = buildClaudeProjects(dir, [
      {
        // A SECOND project, so a project filter changes the answer. With one
        // project, a filter that silently did nothing still matched.
        slug: '-work-project-two',
        sessions: [
          {
            sessionId: 'cc-2',
            lines: [
              assistantLine({
                sessionId: 'cc-2',
                requestId: 'r9',
                messageId: 'm9',
                input: 7,
                output: 55,
                cacheRead: 5000,
                cwd: '/work/project-two',
                model: 'claude-haiku-4-5',
                timestamp: new Date(now - 20_000).toISOString(),
                stopReason: 'end_turn',
              }),
            ],
          },
        ],
      },
      {
        slug: '-work-project-one',
        sessions: [
          {
            sessionId: 'cc-1',
            lines: [
              assistantLine({
                sessionId: 'cc-1',
                requestId: 'r1',
                messageId: 'm1',
                input: 3,
                output: 271,
                cacheRead: 83_000,
                cacheWrite5m: 400,
                cacheWrite1h: 900,
                thinking: 88,
                timestamp: new Date(now - 50_000).toISOString(),
                stopReason: 'end_turn',
              }),
              assistantLine({
                sessionId: 'cc-1',
                requestId: 'r2',
                messageId: 'm2',
                input: 1,
                output: 33,
                cacheRead: 2000,
                model: 'claude-sonnet-5',
                timestamp: new Date(now - 40_000).toISOString(),
                stopReason: 'end_turn',
              }),
            ],
            subagents: [
              {
                name: 'agent-a',
                lines: [
                  assistantLine({
                    sessionId: 'cc-1',
                    requestId: 'r3',
                    messageId: 'm3',
                    input: 1,
                    output: 17,
                    cacheRead: 900,
                    timestamp: new Date(now - 30_000).toISOString(),
                    stopReason: 'end_turn',
                  }),
                ],
              },
            ],
          },
        ],
      },
    ]);

    env = {
      ...process.env,
      AI_USAGE_DB: join(dir, 'usage.db'),
      AI_USAGE_OPENCODE_DB: openCodeDb,
      AI_USAGE_CLAUDE_PROJECTS: claudeProjects,
      AI_USAGE_CODEX_HOME: join(dir, 'absent-codex-home'),
      AI_USAGE_FRESHNESS_MS: '0',
      // Hermetic: the CLI and the server must render the same bytes, and neither
      // may reach the registry to do it.
      AI_USAGE_NO_UPDATE_CHECK: '1',
      // Hermetic: the once-per-machine star flag must land in the temp dir,
      // never in the developer's real config directory.
      AI_USAGE_HOME: join(dir, 'config'),
    };

    // Populate the shared database once, through the CLI.
    execFileSync(process.execPath, [CLI, 'sync'], { env, encoding: 'utf8' });

    transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env });
    client = new Client({ name: 'parity-client', version: '1.0.0' });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function cli(args: string[]): string {
    return execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' }).trimEnd();
  }

  async function toolText(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await client.callTool({ name, arguments: args });
    return (result.content as { type: string; text: string }[])[0]!.text.trimEnd();
  }

  it('stats --today matches usage_summary exactly', async () => {
    expect(cli(['stats', '--today'])).toBe(await toolText('usage_summary', { today: true }));
  });

  it('stats (all time) matches usage_summary with no period', async () => {
    expect(cli(['stats'])).toBe(await toolText('usage_summary', {}));
  });

  it('stats --no-subagents matches usage_summary includeSubagents=false', async () => {
    expect(cli(['stats', '--no-subagents'])).toBe(
      await toolText('usage_summary', { includeSubagents: false }),
    );
  });

  it('report matches usage_report, including its 7-day default', async () => {
    expect(cli(['report'])).toBe(await toolText('usage_report', {}));
    expect(cli(['report', '--days', '30'])).toBe(await toolText('usage_report', { days: 30 }));
  });

  it('models matches model_usage', async () => {
    expect(cli(['models'])).toBe(await toolText('model_usage', {}));
  });

  it('clients matches client_usage', async () => {
    expect(cli(['clients'])).toBe(await toolText('client_usage', {}));
  });

  it('projects matches project_usage', async () => {
    expect(cli(['projects'])).toBe(await toolText('project_usage', {}));
  });

  it('projects --project narrows both frontends the same way', async () => {
    const text = cli(['projects', '--project', '/work/project-one']);
    expect(text).toBe(await toolText('project_usage', { projectPaths: ['/work/project-one'] }));
    // The filter must actually bite, or this asserts that two unfiltered reports
    // are equal -- which they would be even if the filter were dropped entirely.
    expect(text).not.toContain('/work/project-two');
  });

  it('agrees on a multi-valued scope filter', async () => {
    const both = cli(['projects', '--project', '/work/project-one,/work/project-two']);
    expect(both).toBe(
      await toolText('project_usage', {
        projectPaths: ['/work/project-one', '/work/project-two'],
      }),
    );
    expect(both).toContain('/work/project-one');
    expect(both).toContain('/work/project-two');
  });

  it('agrees on a repeated scope flag, which is the same as a comma list', async () => {
    expect(
      cli(['projects', '--project', '/work/project-one', '--project', '/work/project-two']),
    ).toBe(cli(['projects', '--project', '/work/project-one,/work/project-two']));
  });

  it('agrees on ordering and paging', async () => {
    expect(cli(['projects', '--sort', 'estimated-cost'])).toBe(
      await toolText('project_usage', { sort: 'estimated-cost' }),
    );
    expect(cli(['sessions', '--limit', '1', '--offset', '1'])).toBe(
      await toolText('recent_sessions', { limit: 1, offset: 1 }),
    );
    expect(cli(['sessions', '--sort', 'estimated-cost', '--limit', '2'])).toBe(
      await toolText('recent_sessions', { sort: 'estimated-cost', limit: 2 }),
    );
  });

  it('agrees on every time grain', async () => {
    for (const grain of ['hour', 'day', 'hour-of-day'] as const) {
      expect(cli(['daily', '--days', '2', '--grain', grain])).toBe(
        await toolText('daily_usage', { days: 2, grain }),
      );
    }
  });

  it('agrees on a cross-axis breakdown', async () => {
    expect(cli(['breakdown', '--by', 'project,day'])).toBe(
      await toolText('usage_breakdown', { axes: ['project', 'day'] }),
    );
    expect(cli(['breakdown', '--by', 'client,model', '--sort', 'estimated-cost'])).toBe(
      await toolText('usage_breakdown', {
        axes: ['client', 'model'],
        sort: 'estimated-cost',
      }),
    );
  });

  it('agrees on a period comparison', async () => {
    expect(cli(['stats', '--days', '1', '--compare', 'previous'])).toBe(
      await toolText('usage_summary', { days: 1, compare: 'previous' }),
    );
  });

  it('agrees that an unmatched scope is a warning, not an empty period', async () => {
    const text = cli(['stats', '--model', 'no-such-model']);
    expect(text).toBe(await toolText('usage_summary', { models: ['no-such-model'] }));
    expect(text).toContain('WARNING');
  });

  it('daily matches daily_usage', async () => {
    expect(cli(['daily'])).toBe(await toolText('daily_usage', {}));
  });

  it('daily --today matches daily_usage today=true', async () => {
    expect(cli(['daily', '--today'])).toBe(await toolText('daily_usage', { today: true }));
  });

  it('counterfactual matches counterfactual_cost', async () => {
    expect(cli(['counterfactual'])).toBe(await toolText('counterfactual_cost', {}));
  });

  it('counterfactual --models matches the tool given the same targets', async () => {
    // Two frontends, one list of target models, one ordering. If the scenario
    // sort or the caveat set drifted between them, this is where it shows.
    expect(cli(['counterfactual', '--target-models', 'claude-sonnet-5,claude-haiku-4-5'])).toBe(
      await toolText('counterfactual_cost', {
        targetModels: ['claude-sonnet-5', 'claude-haiku-4-5'],
      }),
    );
  });

  it('sessions matches recent_sessions', async () => {
    expect(cli(['sessions', '--limit', '5'])).toBe(await toolText('recent_sessions', { limit: 5 }));
  });

  it('session <id> matches session_usage', async () => {
    expect(cli(['session', 'cc-1'])).toBe(await toolText('session_usage', { sessionId: 'cc-1' }));
  });

  it('limits matches plan_usage, before any reading and after the status line keeps one', async () => {
    expect(cli(['limits'])).toBe(await toolText('plan_usage', {}));

    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const line = execFileSync(process.execPath, [CLI, 'statusline', '--no-color'], {
      env,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'cc-1',
        rate_limits: { five_hour: { used_percentage: 40, resets_at: resetsAt } },
      }),
    });
    expect(line).toMatch(/^5h 40% ↻/);

    const text = cli(['limits']);
    expect(text).toContain('Used:        40%');
    expect(text).toBe(await toolText('plan_usage', {}));
  });

  it('agrees on the numbers themselves, not just the rendering', async () => {
    const cliJson = JSON.parse(
      execFileSync(process.execPath, [CLI, 'stats', '--today', '--json'], {
        env,
        encoding: 'utf8',
      }),
    );
    const result = await client.callTool({ name: 'usage_summary', arguments: { today: true } });
    const structured = result.structuredContent as any;
    expect(structured.totals.inputTokens).toBe(cliJson.overall.inputTokens);
    expect(structured.totals.outputTokens).toBe(cliJson.overall.outputTokens);
    expect(structured.totals.cacheReadTokens).toBe(cliJson.overall.cacheReadTokens);
    expect(structured.totals.cacheWriteTokens).toBe(cliJson.overall.cacheWriteTokens);
    expect(structured.totals.totalTokens).toBe(cliJson.overall.totalTokens);
    expect(structured.cost.reported).toBe(cliJson.overall.cost.reported);
    expect(structured.cost.estimated).toBe(cliJson.overall.cost.estimated);
  });
});
