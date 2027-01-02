import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { localMidnight } from '../../src/services/habit-service.js';
import {
  assistantLine,
  buildClaudeProjects,
  buildOpenCodeDb,
  tempDir,
  type ClaudeLine,
} from '../fixtures/build-fixtures.js';

const CLI = resolve('dist/cli/index.js');
const MIN = 60_000;

/**
 * The habit hooks as the shipped binary: real stdin, real exit codes. A
 * SessionEnd or UserPromptSubmit hook that exits non-zero, or a brief that
 * repeats on every prompt, is worse than no habit surface at all.
 */
describe('habit hooks (CLI)', () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing. Run \`npm run build\` first.`);

  const dir = tempDir('habit-hooks-');
  const now = new Date();
  const noon = new Date(localMidnight(now, 1).getTime() + 12 * 60 * MIN);
  const line = (sessionId: string, i: number, at: Date, cacheRead: number, write = 500) =>
    assistantLine({
      sessionId,
      requestId: `${sessionId}-r${i}`,
      messageId: `${sessionId}-m${i}`,
      timestamp: at.toISOString(),
      output: 200,
      cacheRead,
      cacheWrite5m: write,
      stopReason: 'end_turn',
    });
  const yesterday: ClaudeLine[] = [
    ...Array.from({ length: 6 }, (_, i) =>
      line('yesterday', i, new Date(noon.getTime() + i * MIN), 300_000),
    ),
    line('yesterday', 6, new Date(noon.getTime() + 36 * MIN), 0, 300_000),
  ];
  const today: ClaudeLine[] = [0, 1, 2].map((i) =>
    line('today', i, new Date(now.getTime() - (3 - i) * MIN), 300_000, 1_000),
  );
  const projects = buildClaudeProjects(dir, [
    {
      slug: '-work-project',
      sessions: [
        { sessionId: 'yesterday', lines: yesterday },
        { sessionId: 'today', lines: today },
      ],
    },
  ]);
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AI_USAGE_HOME: dir,
    AI_USAGE_CLAUDE_PROJECTS: projects,
    AI_USAGE_OPENCODE_DB: buildOpenCodeDb(dir, { sessions: [], messages: [] }),
    AI_USAGE_CODEX_HOME: join(dir, 'absent-codex-home'),
    AI_USAGE_NO_UPDATE_CHECK: '1',
    AI_USAGE_NO_PRICING_REFRESH: '1',
  };
  delete baseEnv.CI;
  delete baseEnv.AI_USAGE_NO_RECEIPT;
  delete baseEnv.AI_USAGE_NO_MORNING_BRIEF;

  const run = (args: string[], input: string, env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: { ...baseEnv, ...env },
      input,
      encoding: 'utf8',
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('receipt --hook prints the receipt JSON and exits 0', () => {
    const r = run(
      ['receipt', '--hook'],
      JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }),
    );
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as { systemMessage: string; terminalSequence: string };
    expect(out.systemMessage).toContain('ai-usage receipt -- today');
    expect(out.systemMessage).toContain('vs yesterday');
    expect(out.terminalSequence).toContain(']777;notify;ai-usage receipt;');
  });

  it('receipt --hook is silent with the opt-out, and exits 0 on garbage stdin', () => {
    const off = run(['receipt', '--hook'], '{}', { AI_USAGE_NO_RECEIPT: '1' });
    expect(off.status).toBe(0);
    expect(off.stdout).toBe('');
    const garbage = run(['receipt', '--hook'], 'not json');
    expect(garbage.status).toBe(0);
    expect(garbage.stdout).toContain('ai-usage receipt');
  });

  it('hook shows the morning brief once, then only the context warning', () => {
    const payload = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      prompt: 'hi',
      transcript_path: join(projects, '-work-project', 'today.jsonl'),
    });
    const first = run(['hook'], payload);
    expect(first.status).toBe(0);
    const out = JSON.parse(first.stdout) as { systemMessage: string };
    expect(out.systemMessage).toContain('ai-usage morning brief -- yesterday');
    expect(out.systemMessage).toContain('biggest cache break');

    const second = run(['hook'], payload);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain('morning brief');
  });

  it('manual receipt and brief print the same lines without claiming the day', () => {
    expect(run(['receipt'], '').stdout).toContain('ai-usage receipt -- today');
    expect(run(['brief'], '').stdout).toContain('ai-usage morning brief -- yesterday');
  });
});
