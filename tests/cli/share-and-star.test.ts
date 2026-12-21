import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgError, parseArgs } from '../../src/cli/args.js';
import { maybeShowStarPrompt } from '../../src/cli/star-prompt.js';
import { formatShareCard } from '../../src/services/formatter.js';
import type { UsageReport } from '../../src/services/report-service.js';

/** A report carrying every identifying field the share card must never print. */
function report(): UsageReport {
  return {
    period: 'last 7 days',
    turns: 11,
    sessions: 2,
    totalTokens: 1_234_567,
    weight: { estimatedCost: 42, weightedTurns: 11, unweightedTurns: 0 },
    contextCarry: {
      thresholdTokens: 100_000,
      estimatedCost: 15,
      share: 0.371,
      turns: 7,
      sessionsOverLarge: 1,
      largestContextTokens: 735_200,
    },
    cacheRebuilds: { count: 12, afterIdle: 12, estimatedCost: 4, share: 0.102, unpriced: 0 },
    wasteShare: 0.473,
    verdict: 'high-waste',
    topSessions: [
      {
        sessionId: 'secret-session-id',
        client: 'claude-code',
        title: 'Refactor the tariff service',
        gitBranch: 'feat/secret-branch',
        projectPath: '/home/someone/secret-project',
        turns: 7,
        startedAt: '2026-12-01T00:00:00Z',
        endedAt: '2026-12-01T01:00:00Z',
        estimatedCost: 20,
        share: 0.477,
        peakContextTokens: 735_200,
        carryCost: 10,
        carryTurns: 4,
        lastContextTokens: 300_000,
        rebuilds: 3,
      },
    ],
    topBranches: [
      { gitBranch: 'feat/secret-branch', sessions: 1, turns: 7, estimatedCost: 20, share: 0.477 },
    ],
    actions: [],
    fixes: ['Compact earlier. Largest: "Refactor the tariff service".'],
    caveats: [],
  };
}

describe('report --share card', () => {
  it('prints the aggregate shares with their basis, and nothing identifying', () => {
    const card = formatShareCard(report());
    expect(card).toContain('47.3%');
    expect(card).toContain('37.1%');
    expect(card).toContain('12 times, 12 after an idle break');
    expect(card).toContain('weighted by API-equivalent list price');
    expect(card).toContain('npx ai-usage-mcp');
    for (const secret of [
      'secret-session-id',
      'Refactor the tariff service',
      'feat/secret-branch',
      'secret-project',
    ]) {
      expect(card).not.toContain(secret);
    }
  });

  it('says there is nothing to weigh rather than printing invented shares', () => {
    const empty = { ...report(), verdict: 'no-data' as const, wasteShare: 0 };
    expect(formatShareCard(empty)).toContain('nothing to weigh');
    expect(formatShareCard(empty)).not.toContain('%');
  });

  it('is refused on other commands and with --json, never silently ignored', () => {
    expect(parseArgs(['report', '--share']).share).toBe(true);
    expect(() => parseArgs(['stats', '--share'])).toThrow(ArgError);
    expect(() => parseArgs(['report', '--share', '--json'])).toThrow(ArgError);
    expect(() => parseArgs(['report', '--share', '--field', 'turns'])).toThrow(ArgError);
  });
});

describe('one-time star prompt', () => {
  function flagPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'star-prompt-'));
    return { dir, path: join(dir, 'star-prompt.json') };
  }

  it('shows once on a terminal, then never again', () => {
    const { dir, path } = flagPath();
    try {
      const shown: string[] = [];
      const opts = { flagPath: path, env: {}, isTTY: true, write: (t: string) => shown.push(t) };
      expect(maybeShowStarPrompt(opts)).toBe(true);
      expect(shown.join('')).toContain('github.com/MohitBansal321/ai-usage-mcp');
      expect(maybeShowStarPrompt(opts)).toBe(false);
      expect(shown).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never shows into a pipe or CI, and does not burn the one ask there', () => {
    const { dir, path } = flagPath();
    try {
      const shown: string[] = [];
      const write = (t: string) => shown.push(t);
      expect(maybeShowStarPrompt({ flagPath: path, env: {}, isTTY: false, write })).toBe(false);
      expect(maybeShowStarPrompt({ flagPath: path, env: { CI: '1' }, isTTY: true, write })).toBe(
        false,
      );
      // Still available to the first real terminal run afterwards.
      expect(maybeShowStarPrompt({ flagPath: path, env: {}, isTTY: true, write })).toBe(true);
      expect(shown).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honours the opt-out permanently', () => {
    const { dir, path } = flagPath();
    try {
      const shown: string[] = [];
      const write = (t: string) => shown.push(t);
      const env = { AI_USAGE_NO_STAR_PROMPT: '1' };
      expect(maybeShowStarPrompt({ flagPath: path, env, isTTY: true, write })).toBe(false);
      expect(maybeShowStarPrompt({ flagPath: path, env: {}, isTTY: true, write })).toBe(false);
      expect(shown).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
