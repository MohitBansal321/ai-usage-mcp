import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AggregateRow, TurnRow } from '../db/repositories/usage-repository.js';
import { detectCacheBreaks, type BreakPricer, type CacheBreakEvent } from './cache-breaks.js';
import { configDir } from './config-dir.js';
import type { DailyGlance } from './glance-service.js';
import type { ReportAction, UsageReport } from './report-service.js';

/**
 * The two habit surfaces: a receipt when a Claude Code session ends, and a
 * brief on the first prompt of the day.
 *
 * A report is run once and forgotten; these arrive inside work the person is
 * already doing. Both follow the same formula -- one number, how it compares
 * with yesterday, and one action -- and both are composed from the glance and
 * report the other surfaces already produce, so no figure here can disagree
 * with `ai-usage glance` or `ai-usage report`.
 *
 * Unavailable stays unavailable: no turns yesterday means no baseline (never
 * "+100%"), a day with no priced turns has no waste share (never 0%), and no
 * plan-limit reading means pace is unavailable, with the way to turn it on.
 * Reported and estimated cost stay in their separate buckets throughout.
 */

export interface DayWaste {
  verdict: UsageReport['verdict'];
  /** Absent when the day had no priced turns to weigh -- unavailable, not 0. */
  wasteShare?: number;
  contextCarryShare?: number;
  cacheRebuildShare?: number;
  cacheRebuilds: number;
  turns: number;
}

export interface SessionReceipt {
  /** Local calendar day the receipt covers, ISO date. */
  date: string;
  today: AggregateRow;
  waste: DayWaste;
  yesterday: {
    date: string;
    totals: AggregateRow;
    waste: DayWaste;
    /** Today vs yesterday total tokens, as a fraction. Absent with no baseline. */
    tokenDelta?: number;
    /** Waste share change in percentage points. Absent if either day is unpriced. */
    wasteDeltaPoints?: number;
  };
  /** Plan-limit windows and pace, exactly as the glance reports them. */
  plan: DailyGlance['plan'];
  /** The one action worth taking next, most valuable first from today's report. */
  action?: ReportAction;
  caveats: string[];
}

export interface MorningBrief {
  /** Local calendar day the brief is shown on, ISO date. */
  date: string;
  yesterday: {
    date: string;
    totals: AggregateRow;
    waste: DayWaste;
  };
  /** The costliest cache break yesterday (largest rewrite when unpriced). */
  biggestCacheBreak?: CacheBreakEvent;
  /** The one action for today, derived from yesterday's measured waste. */
  action: string;
  caveats: string[];
}

/** Local ISO date (`YYYY-MM-DD`) for a moment, in the user's timezone. */
export function localDate(now: Date): string {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
}

/** Local midnight `offsetDays` before `now`'s day. */
export function localMidnight(now: Date, offsetDays = 0): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - offsetDays);
  return d;
}

function dayWaste(report: UsageReport): DayWaste {
  const priced = report.verdict !== 'no-data';
  return {
    verdict: report.verdict,
    ...(priced
      ? {
          wasteShare: report.wasteShare,
          contextCarryShare: report.contextCarry.share,
          cacheRebuildShare: report.cacheRebuilds.share,
        }
      : {}),
    cacheRebuilds: report.cacheRebuilds.count,
    turns: report.turns,
  };
}

const WASTE_CAVEAT =
  'Waste shares are weighted by API-equivalent list price -- a relative measure, ' +
  'not money spent on a subscription.';

export function composeReceipt(parts: {
  now: Date;
  glance: DailyGlance;
  yesterdayTotals: AggregateRow;
  yesterdayReport: UsageReport;
}): SessionReceipt {
  const { glance } = parts;
  const waste: DayWaste = {
    verdict: glance.waste.verdict,
    ...(glance.waste.verdict !== 'no-data'
      ? {
          wasteShare: glance.waste.wasteShare,
          contextCarryShare: glance.waste.contextCarryShare,
          cacheRebuildShare: glance.waste.cacheRebuildShare,
        }
      : {}),
    cacheRebuilds: glance.waste.cacheRebuilds,
    turns: glance.waste.turns,
  };
  const yesterdayWaste = dayWaste(parts.yesterdayReport);
  const caveats = [WASTE_CAVEAT];
  if (parts.yesterdayTotals.records === 0) {
    caveats.push('No turns were recorded yesterday, so there is no baseline to compare with.');
  }
  if (glance.plan.noReadings) {
    caveats.push(
      'No plan-limit reading has been recorded, so limit pace is unavailable -- not 0%. ' +
        'Run `ai-usage setup` to make ai-usage your Claude Code status line.',
    );
  }
  const action = glance.actions[0];
  return {
    date: glance.date,
    today: glance.today,
    waste,
    yesterday: {
      date: localDate(localMidnight(parts.now, 1)),
      totals: parts.yesterdayTotals,
      waste: yesterdayWaste,
      ...(parts.yesterdayTotals.totalTokens > 0
        ? {
            tokenDelta:
              (glance.today.totalTokens - parts.yesterdayTotals.totalTokens) /
              parts.yesterdayTotals.totalTokens,
          }
        : {}),
      ...(waste.wasteShare !== undefined && yesterdayWaste.wasteShare !== undefined
        ? { wasteDeltaPoints: (waste.wasteShare - yesterdayWaste.wasteShare) * 100 }
        : {}),
    },
    plan: glance.plan,
    ...(action ? { action } : {}),
    caveats,
  };
}

/**
 * The costliest cache break in a set of turns, grouped by session the way the
 * report groups them. Priced breaks rank by their write premium; when none
 * can be priced, the largest rewrite wins and its cost stays unavailable.
 */
export function biggestCacheBreak(
  turns: Iterable<TurnRow>,
  priceBreak?: BreakPricer,
): CacheBreakEvent | undefined {
  const sessions = new Map<string, TurnRow[]>();
  for (const turn of turns) {
    const key = `${turn.client}\u0000${turn.sessionId}`;
    const list = sessions.get(key) ?? [];
    list.push(turn);
    sessions.set(key, list);
  }
  let best: CacheBreakEvent | undefined;
  for (const list of sessions.values()) {
    for (const event of detectCacheBreaks(list, {}, priceBreak)) {
      if (!best) best = event;
      else if (
        event.estimatedExtraCost !== undefined &&
        (best.estimatedExtraCost === undefined ||
          event.estimatedExtraCost > best.estimatedExtraCost)
      )
        best = event;
      else if (
        event.estimatedExtraCost === undefined &&
        best.estimatedExtraCost === undefined &&
        event.cacheWriteTokens > best.cacheWriteTokens
      )
        best = event;
    }
  }
  return best;
}

/**
 * Today's one action, from yesterday's measured waste. The report's own
 * priced actions win when one still applies; otherwise the dominant waste
 * kind names the habit to change, and a healthy day says what to keep doing.
 */
function briefAction(report: UsageReport, biggest: CacheBreakEvent | undefined): string {
  const priced = report.actions[0];
  if (priced) {
    const name = priced.title ?? priced.sessionId.slice(0, 8);
    return priced.kind === 'compact-now'
      ? `Compact "${name}" before continuing -- it is still carrying a large context.`
      : `Don't resume "${name}" cold -- start fresh, or /compact first.`;
  }
  if (report.verdict === 'no-data')
    return 'No priced turns yesterday, so there is nothing to act on yet -- the brief starts once a day of usage is recorded.';
  if (biggest && biggest.idleMs > 5 * 60 * 1000)
    return "After a long break, start a fresh session (or /compact first) instead of resuming cold -- yesterday's biggest cache break was a resume past the 5-minute prompt-cache TTL.";
  if (report.cacheRebuilds.share >= report.contextCarry.share && report.cacheRebuilds.count > 0)
    return 'Keep the start of a session stable today: model, speed, CLAUDE.md and MCP/tool changes belong between sessions, not during one.';
  if (report.contextCarry.share >= 0.05)
    return 'Compact earlier today: run /compact once a session passes ~100k tokens of context, and start a fresh session for each new task.';
  return 'Keep doing what worked yesterday: compact around ~100k context and start a fresh session per task.';
}

export function composeMorningBrief(parts: {
  now: Date;
  yesterdayTotals: AggregateRow;
  yesterdayReport: UsageReport;
  biggestCacheBreak?: CacheBreakEvent;
}): MorningBrief {
  const caveats = [WASTE_CAVEAT];
  if (parts.yesterdayTotals.records === 0) {
    caveats.push('No turns were recorded yesterday.');
  }
  if (parts.biggestCacheBreak && parts.biggestCacheBreak.estimatedExtraCost === undefined) {
    caveats.push(
      'The biggest cache break is on a model with no price, so its extra cost is unavailable -- not $0.',
    );
  }
  return {
    date: localDate(parts.now),
    yesterday: {
      date: localDate(localMidnight(parts.now, 1)),
      totals: parts.yesterdayTotals,
      waste: dayWaste(parts.yesterdayReport),
    },
    ...(parts.biggestCacheBreak ? { biggestCacheBreak: parts.biggestCacheBreak } : {}),
    action: briefAction(parts.yesterdayReport, parts.biggestCacheBreak),
    caveats,
  };
}

// --- once-per-day state for the morning brief -------------------------------

export interface MorningBriefStateOptions {
  /** Injected in tests; defaults to the flag file in the config directory. */
  statePath?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export function morningBriefStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AI_USAGE_MORNING_BRIEF_STATE ?? join(configDir(), 'morning-brief.json');
}

/** Opt-outs: `AI_USAGE_NO_MORNING_BRIEF=1`, `AI_USAGE_NO_RECEIPT=1`, either in CI. */
export function morningBriefEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.CI && env.AI_USAGE_NO_MORNING_BRIEF !== '1';
}

export function receiptEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.CI && env.AI_USAGE_NO_RECEIPT !== '1';
}

/**
 * Claims today's brief: true only for the first caller of the local day.
 * The claim is written before the brief is composed, so two prompts racing
 * at 9am cannot both show it; a caller whose composition then fails releases
 * the claim so the next prompt retries. A state file that cannot be written
 * means no brief at all -- one that repeats on every prompt because it could
 * not record itself is worse than none.
 */
export function claimMorningBrief(options: MorningBriefStateOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (!morningBriefEnabled(env)) return false;
  const today = localDate(options.now ?? new Date());
  const statePath = options.statePath ?? morningBriefStatePath(env);
  try {
    if (existsSync(statePath)) {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { date?: unknown };
      if (parsed.date === today) return false;
    }
  } catch {
    // Unreadable state is treated as no claim yet; the write below replaces it.
  }
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify({ date: today }, null, 2)}\n`);
  } catch {
    return false;
  }
  return true;
}

/** Undoes today's claim after a failed composition, so the next prompt retries. */
export function releaseMorningBrief(options: MorningBriefStateOptions = {}): void {
  const env = options.env ?? process.env;
  const today = localDate(options.now ?? new Date());
  const statePath = options.statePath ?? morningBriefStatePath(env);
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { date?: unknown };
    if (parsed.date === today) rmSync(statePath, { force: true });
  } catch {
    // Nothing readable to release; the next claim overwrites it anyway.
  }
}
