import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { UsageService } from '../../src/services/usage-service.js';
import {
  claimMorningBrief,
  localMidnight,
  releaseMorningBrief,
} from '../../src/services/habit-service.js';
import {
  formatMorningBrief,
  formatMorningBriefHook,
  formatReceipt,
  formatReceiptHook,
} from '../../src/services/formatter.js';
import { parseArgs } from '../../src/cli/args.js';
import {
  assistantLine,
  buildClaudeProjects,
  buildOpenCodeDb,
  tempDir,
  type ClaudeLine,
} from '../fixtures/build-fixtures.js';

const MIN = 60_000;
let dir: string | undefined;
let service: UsageService | undefined;

afterEach(() => {
  service?.close();
  delete process.env.AI_USAGE_CLAUDE_PROJECTS;
  delete process.env.AI_USAGE_OPENCODE_DB;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  service = undefined;
});

function line(
  sessionId: string,
  i: number,
  at: Date,
  cacheRead: number,
  cacheWrite5m = 500,
): ClaudeLine {
  return assistantLine({
    sessionId,
    requestId: `${sessionId}-r${i}`,
    messageId: `${sessionId}-m${i}`,
    timestamp: at.toISOString(),
    output: 200,
    cacheRead,
    cacheWrite5m,
    stopReason: 'end_turn',
  });
}

async function open(sessions: { sessionId: string; lines: ClaudeLine[] }[]): Promise<UsageService> {
  dir = tempDir('habit-');
  process.env.AI_USAGE_CLAUDE_PROJECTS = buildClaudeProjects(dir, [
    { slug: '-work-project', sessions },
  ]);
  process.env.AI_USAGE_OPENCODE_DB = buildOpenCodeDb(dir, { sessions: [], messages: [] });
  service = UsageService.open({ dbPath: join(dir, 'usage.db') });
  await service.sync();
  return service;
}

/** Yesterday: a warm 300k session resumed cold after 30 idle minutes. */
function yesterdaySession(now: Date): ClaudeLine[] {
  const noon = new Date(localMidnight(now, 1).getTime() + 12 * 60 * MIN);
  const warm = Array.from({ length: 6 }, (_, i) =>
    line('yesterday', i, new Date(noon.getTime() + i * MIN), 300_000),
  );
  const resumed = line('yesterday', 6, new Date(noon.getTime() + 36 * MIN), 0, 300_000);
  return [...warm, resumed];
}

describe('session-end receipt', () => {
  it('compares today with yesterday and names pace and one action', async () => {
    const now = new Date();
    const svc = await open([
      { sessionId: 'yesterday', lines: yesterdaySession(now) },
      {
        sessionId: 'today',
        lines: [0, 1, 2].map((i) =>
          line('today', i, new Date(now.getTime() - (3 - i) * MIN), 300_000, 1_000),
        ),
      },
    ]);
    const receipt = svc.sessionReceipt(now);
    expect(receipt.today.records).toBe(3);
    expect(receipt.yesterday.totals.records).toBe(7);
    expect(receipt.yesterday.tokenDelta).toBeLessThan(0);
    expect(receipt.waste.wasteShare).toBeGreaterThan(0);
    expect(receipt.yesterday.waste.wasteShare).toBeGreaterThan(0);
    expect(receipt.yesterday.wasteDeltaPoints).toBeDefined();
    expect(receipt.action?.kind).toBe('compact-now');

    const text = formatReceipt(receipt);
    expect(text).toContain('ai-usage receipt -- today');
    expect(text).toContain('vs yesterday');
    expect(text).toContain('limit pace unavailable');
    expect(text).toContain('next: /compact');
    expect(text).not.toContain('\n');

    // SessionEnd discards systemMessage, so the hook form also carries an
    // OSC 777 notification whose body cannot contain the field separator.
    const hook = JSON.parse(formatReceiptHook(receipt)) as {
      systemMessage: string;
      terminalSequence: string;
    };
    expect(hook.systemMessage).toBe(text);
    expect(hook.terminalSequence).toContain(']777;notify;ai-usage receipt;');
    expect(hook.terminalSequence.split(';')).toHaveLength(4);
  });

  it('reports unavailable, never zero, with no data and no baseline', async () => {
    const svc = await open([]);
    const receipt = svc.sessionReceipt();
    expect(receipt.waste.wasteShare).toBeUndefined();
    expect(receipt.yesterday.tokenDelta).toBeUndefined();
    expect(receipt.yesterday.wasteDeltaPoints).toBeUndefined();
    expect(formatReceipt(receipt)).toContain('no turns recorded today');
    expect(receipt.caveats.join(' ')).toContain('no baseline');
  });
});

describe('morning brief', () => {
  it("names yesterday's biggest cache break and today's action", async () => {
    const now = new Date();
    const svc = await open([{ sessionId: 'yesterday', lines: yesterdaySession(now) }]);
    const brief = svc.morningBrief(now);
    expect(brief.yesterday.totals.records).toBe(7);
    expect(brief.yesterday.waste.wasteShare).toBeGreaterThan(0);
    expect(brief.biggestCacheBreak?.cacheWriteTokens).toBe(300_000);
    expect(brief.biggestCacheBreak?.estimatedExtraCost).toBeGreaterThan(0);
    expect(brief.biggestCacheBreak?.idleMs).toBeGreaterThan(5 * MIN);
    expect(brief.action.length).toBeGreaterThan(0);

    const text = formatMorningBrief(brief);
    expect(text).toContain('ai-usage morning brief -- yesterday');
    expect(text).toContain('biggest cache break');
    expect(text).toContain('API-equivalent');
    expect(text).toContain('today:');
    expect(text).not.toContain('\n');

    const hook = JSON.parse(
      formatMorningBriefHook(
        brief,
        JSON.stringify({
          systemMessage: 'context warning',
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: 'compact advice',
          },
        }),
      ),
    ) as {
      systemMessage: string;
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(hook.systemMessage).toContain('morning brief');
    expect(hook.systemMessage).toContain('context warning');
    expect(hook.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(hook.hookSpecificOutput.additionalContext).toContain('compact advice');
  });

  it('says no turns yesterday instead of inventing a waste share', async () => {
    const svc = await open([]);
    const brief = svc.morningBrief();
    expect(brief.yesterday.waste.wasteShare).toBeUndefined();
    expect(brief.biggestCacheBreak).toBeUndefined();
    expect(formatMorningBrief(brief)).toContain('no turns recorded yesterday');
  });
});

describe('morning brief once-per-day claim', () => {
  it('claims once per local day, releases on failure, honours opt-outs', () => {
    dir = tempDir('habit-state-');
    const statePath = join(dir, 'morning-brief.json');
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * MIN);

    expect(claimMorningBrief({ statePath, env: { AI_USAGE_NO_MORNING_BRIEF: '1' }, now })).toBe(
      false,
    );
    expect(claimMorningBrief({ statePath, env: { CI: '1' }, now })).toBe(false);
    // Neither opt-out claimed the day.
    expect(claimMorningBrief({ statePath, env: {}, now })).toBe(true);
    expect(claimMorningBrief({ statePath, env: {}, now })).toBe(false);

    releaseMorningBrief({ statePath, env: {}, now });
    expect(claimMorningBrief({ statePath, env: {}, now })).toBe(true);
    expect(claimMorningBrief({ statePath, env: {}, now: tomorrow })).toBe(true);
  });
});

describe('receipt --hook flag', () => {
  it('belongs to receipt only', () => {
    expect(parseArgs(['receipt', '--hook']).hook).toBe(true);
    expect(() => parseArgs(['glance', '--hook'])).toThrow('--hook belongs to the receipt');
  });
});
