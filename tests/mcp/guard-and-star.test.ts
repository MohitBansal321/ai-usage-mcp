import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askBeforeProceeding } from '../../src/mcp/tools/budget-guard.js';
import { claimStarPrompt } from '../../src/services/star-prompt.js';
import { maybeShowStarPrompt } from '../../src/cli/star-prompt.js';
import type { GuardDecision } from '../../src/services/budget-guard-service.js';

function decision(level: GuardDecision['level']): GuardDecision {
  return {
    level,
    amount: 100,
    basis: 'estimated',
    period: 'month',
    periodLabel: 'June 2026 (local)',
    spent: 120,
    remaining: -20,
    fractionUsed: 1.2,
    warnAt: 0.8,
    reason: 'over',
    warning: 'Budget guard: over.',
    budget: {} as GuardDecision['budget'],
  };
}

describe('budget guard elicitation', () => {
  it('asks the person and honours a yes', async () => {
    let seenMessage = '';
    const outcome = await askBeforeProceeding(decision('over'), async (params) => {
      seenMessage = params.message;
      return { action: 'accept', content: { proceed: true } };
    });
    expect(outcome).toEqual({ asked: true, proceed: true });
    expect(seenMessage).toContain('Budget guard');
  });

  it('treats decline and cancel as do not proceed', async () => {
    for (const action of ['decline', 'cancel']) {
      const outcome = await askBeforeProceeding(decision('warn'), async () => ({ action }));
      expect(outcome.asked).toBe(true);
      expect(outcome.proceed).toBe(false);
    }
  });

  it('does not ask when within budget', async () => {
    const outcome = await askBeforeProceeding(decision('ok'), async () => {
      throw new Error('must not be called');
    });
    expect(outcome.asked).toBe(false);
  });

  it('falls back to text when the client cannot elicit, and says so', async () => {
    const outcome = await askBeforeProceeding(decision('over'), undefined);
    expect(outcome.asked).toBe(false);
    expect(outcome.reason).toContain('does not declare elicitation support');
  });

  it('falls back to text when elicitation throws', async () => {
    const outcome = await askBeforeProceeding(decision('over'), async () => {
      throw new Error('client went away');
    });
    expect(outcome.asked).toBe(false);
    expect(outcome.reason).toContain('elicitation failed');
  });
});

describe('share/star across surfaces', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('fires once per machine across MCP and CLI, sharing one flag', () => {
    dir = mkdtempSync(join(tmpdir(), 'star-surfaces-'));
    const flagPath = join(dir, 'star-prompt.json');
    // MCP surface claims it first...
    expect(claimStarPrompt({ flagPath, env: {} })).toBe(true);
    expect(existsSync(flagPath)).toBe(true);
    // ...so the CLI terminal ask never repeats it.
    let written = '';
    expect(
      maybeShowStarPrompt({ flagPath, env: {}, isTTY: true, write: (t) => (written += t) }),
    ).toBe(false);
    expect(written).toBe('');
    expect(claimStarPrompt({ flagPath, env: {} })).toBe(false);
  });

  it('honours the opt-out and still writes the flag', () => {
    dir = mkdtempSync(join(tmpdir(), 'star-surfaces-'));
    const flagPath = join(dir, 'star-prompt.json');
    expect(claimStarPrompt({ flagPath, env: { AI_USAGE_NO_STAR_PROMPT: '1' } })).toBe(false);
    expect(existsSync(flagPath)).toBe(true);
    expect(claimStarPrompt({ flagPath, env: {} })).toBe(false);
  });

  it('never fires in CI', () => {
    dir = mkdtempSync(join(tmpdir(), 'star-surfaces-'));
    const flagPath = join(dir, 'star-prompt.json');
    expect(claimStarPrompt({ flagPath, env: { CI: 'true' } })).toBe(false);
  });
});
