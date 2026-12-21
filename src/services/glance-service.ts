import type { AggregateRow } from '../db/repositories/usage-repository.js';
import type { CacheMetrics } from './cache-metrics.js';
import type { PlanUsageReport } from './plan-limit-service.js';
import type { ReportAction, UsageReport } from './report-service.js';

/**
 * The daily glance: the four numbers worth seeing every day, on one screen.
 *
 * A report is something a person runs once and forgets; a glance is the
 * surface that makes this a habit -- limit pace (will I run out before the
 * reset?), cache hit rate (is the cache paying for itself today?), waste
 * today (how much of today did no new work?), and the one action worth
 * taking now. Everything here is composed from reports the other services
 * already produce; nothing is measured twice and no figure is derived here
 * that another surface could disagree with.
 *
 * Unavailable stays unavailable: no plan reading means the pace line says so
 * (and how to turn it on), no cache traffic means no hit rate -- never 0%.
 */
export interface DailyGlance {
  /** Local calendar day the glance covers, ISO date. */
  date: string;
  /** Today's totals across clients, exactly as `stats --today` aggregates them. */
  today: AggregateRow;
  /** Cache figures for today; hitRate absent when there was no cache traffic. */
  cache: CacheMetrics;
  /** Today's waste report: verdict, shares, and the actions behind them. */
  waste: {
    verdict: UsageReport['verdict'];
    wasteShare: number;
    contextCarryShare: number;
    cacheRebuildShare: number;
    cacheRebuilds: number;
    turns: number;
  };
  /** Plan-limit windows and pace, as Claude Code last reported them. */
  plan: PlanUsageReport;
  /** The actions worth taking now, most valuable first (from today's report). */
  actions: ReportAction[];
  caveats: string[];
}

export function composeGlance(parts: {
  date: string;
  today: AggregateRow;
  cache: CacheMetrics;
  report: UsageReport;
  plan: PlanUsageReport;
}): DailyGlance {
  const caveats: string[] = [
    'Waste shares are weighted by API-equivalent list price -- a relative measure, ' +
      'not money spent on a subscription.',
  ];
  if (parts.plan.noReadings) {
    caveats.push(
      'No plan-limit reading has been recorded, so limit pace is unavailable -- not 0%. ' +
        'Run `ai-usage setup` to make ai-usage your Claude Code status line and readings ' +
        'will be kept from then on.',
    );
  }
  if (parts.cache.hitRate === undefined && parts.cache.cachedInputShare === undefined) {
    caveats.push('No cache traffic recorded today, so there is no hit rate to report.');
  }
  return {
    date: parts.date,
    today: parts.today,
    cache: parts.cache,
    waste: {
      verdict: parts.report.verdict,
      wasteShare: parts.report.wasteShare,
      contextCarryShare: parts.report.contextCarry.share,
      cacheRebuildShare: parts.report.cacheRebuilds.share,
      cacheRebuilds: parts.report.cacheRebuilds.count,
      turns: parts.report.turns,
    },
    plan: parts.plan,
    actions: parts.report.actions,
    caveats,
  };
}
