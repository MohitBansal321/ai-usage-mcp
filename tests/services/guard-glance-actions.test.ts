import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { UsageService } from '../../src/services/usage-service.js';
import { guardConfigFromEnv, guardDecision } from '../../src/services/budget-guard-service.js';
import type { BudgetReport } from '../../src/services/budget-service.js';
import { formatGlance, formatGuard, formatUsageReport } from '../../src/services/formatter.js';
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

function turn(sessionId: string, i: number, minutesAgo: number, cacheRead: number): ClaudeLine {
  return assistantLine({
    sessionId,
    requestId: `${sessionId}-r${i}`,
    messageId: `${sessionId}-m${i}`,
    timestamp: new Date(Date.now() - minutesAgo * MIN).toISOString(),
    output: 200,
    cacheRead,
    cacheWrite5m: 1_000,
    stopReason: 'end_turn',
  });
}

async function open(sessions: { sessionId: string; lines: ClaudeLine[] }[]): Promise<UsageService> {
  dir = tempDir('guard-glance-');
  process.env.AI_USAGE_CLAUDE_PROJECTS = buildClaudeProjects(dir, [
    { slug: '-work-project', sessions },
  ]);
  process.env.AI_USAGE_OPENCODE_DB = buildOpenCodeDb(dir, { sessions: [], messages: [] });
  service = UsageService.open({ dbPath: join(dir, 'usage.db') });
  await service.sync();
  return service;
}

describe('report actions', () => {
  it('prices compact-now from measured carry, and cold-session from the write premium', async () => {
    const svc = await open([
      // Active a minute ago, carrying 300k: compact now.
      { sessionId: 'hot', lines: [0, 1, 2].map((i) => turn('hot', i, 3 - i, 300_000)) },
      // Idle 40 minutes with a 300k context: cold.
      { sessionId: 'cold', lines: [0, 1, 2].map((i) => turn('cold', i, 42 - i, 300_000)) },
      // Small and recent: no action.
      { sessionId: 'small', lines: [turn('small', 0, 1, 10_000)] },
    ]);
    const report = svc.usageReport({ days: 1 });
    const kinds = report.actions.map((a) => `${a.kind}:${a.sessionId}`).sort();
    expect(kinds).toEqual(['cold-session:cold', 'compact-now:hot']);

    const compact = report.actions.find((a) => a.kind === 'compact-now');
    expect(compact?.estimatedSaving).toBeGreaterThan(0);
    expect(compact?.basis).toContain('measured carry cost');
    expect(compact?.message).toContain('Compact now');

    const cold = report.actions.find((a) => a.kind === 'cold-session');
    expect(cold?.estimatedSaving).toBeGreaterThan(0);
    expect(cold?.message).toContain("Don't resume");

    expect(formatUsageReport(report)).toContain('Do this now:');
  });

  it('gives no action for sessions idle more than a day', async () => {
    const svc = await open([
      { sessionId: 'old', lines: [0, 1].map((i) => turn('old', i, 60 * 30 - i, 300_000)) },
    ]);
    expect(svc.usageReport({ days: 7 }).actions).toEqual([]);
  });
});

describe('daily glance', () => {
  it('composes pace, cache, waste and actions; unavailable stays unavailable', async () => {
    const svc = await open([
      { sessionId: 'hot', lines: [0, 1, 2].map((i) => turn('hot', i, 3 - i, 300_000)) },
    ]);
    const glance = svc.dailyGlance();
    expect(glance.today.records).toBe(3);
    expect(glance.cache.hitRate).toBeGreaterThan(0.99);
    expect(glance.waste.verdict).not.toBe('no-data');
    expect(glance.actions.map((a) => a.kind)).toEqual(['compact-now']);
    // No status line has ever run: pace is unavailable, never 0%.
    expect(glance.plan.noReadings).toBe(true);
    const text = formatGlance(glance);
    expect(text).toContain('unavailable (no reading recorded yet)');
    expect(text).toContain('Cache hit rate today:');
    expect(text).toContain('Waste today:');
    expect(text).toContain('ai-usage setup');
  });
});

function budget(overrides: Partial<BudgetReport> = {}): BudgetReport {
  return {
    period: { since: '2026-06-01', until: '2026-07-01', label: 'June 2026 (local)' },
    basis: 'estimated',
    amount: 100,
    spent: 10,
    remaining: 90,
    fractionUsed: 0.1,
    elapsed: { days: 15, totalDays: 30, fraction: 0.5 },
    activeDays: 10,
    projections: {
      perCalendarDay: { ratePerDay: 1, projected: 20, days: 15 },
      perActiveDay: { ratePerDay: 1, projected: 30, days: 10 },
    },
    overBudget: false,
    caveats: [],
    ...overrides,
  };
}

describe('budget guard decision', () => {
  it('is ok well under budget, with no warning', () => {
    const d = guardDecision(budget(), 'month');
    expect(d.level).toBe('ok');
    expect(d.warning).toBeUndefined();
  });

  it('warns past the fraction threshold', () => {
    const d = guardDecision(budget({ spent: 85, remaining: 15, fractionUsed: 0.85 }), 'month');
    expect(d.level).toBe('warn');
    expect(d.warning).toContain('85%');
  });

  it('warns on a projection, labelled as a projection not spend', () => {
    const d = guardDecision(
      budget({
        projections: {
          perCalendarDay: { ratePerDay: 5, projected: 150, overBy: 50, days: 15 },
          perActiveDay: { ratePerDay: 5, projected: 150, overBy: 50, days: 10 },
        },
      }),
      'month',
    );
    expect(d.level).toBe('warn');
    expect(d.reason).toContain('projection, not spend');
  });

  it('is over only on actual spend, never on a forecast', () => {
    const d = guardDecision(
      budget({ spent: 120, remaining: -20, fractionUsed: 1.2, overBudget: true }),
      'month',
    );
    expect(d.level).toBe('over');
    expect(formatGuard(d)).toContain('OVER');
  });

  it('reads guard config from the environment only when amount and basis are both valid', () => {
    expect(guardConfigFromEnv({})).toBeUndefined();
    expect(guardConfigFromEnv({ AI_USAGE_BUDGET_AMOUNT: '500' })).toBeUndefined();
    expect(
      guardConfigFromEnv({ AI_USAGE_BUDGET_AMOUNT: '500', AI_USAGE_BUDGET_BASIS: 'estimated' }),
    ).toEqual({ amount: 500, basis: 'estimated', period: 'month', warnAt: 0.8 });
    expect(
      guardConfigFromEnv({ AI_USAGE_BUDGET_AMOUNT: 'x', AI_USAGE_BUDGET_BASIS: 'estimated' }),
    ).toBeUndefined();
  });
});
