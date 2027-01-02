import type { AggregateRow, Page, SessionRow } from '../db/repositories/usage-repository.js';
import type { CostTotals } from '../models/usage-record.js';
import { CLIENT_IDS } from '../models/usage-record.js';
import type {
  BreakdownReport,
  CacheHealthReport,
  ClientReport,
  DailyReport,
  ModelReport,
  PageInfo,
  ProjectReport,
  SessionDetail,
  SummaryReport,
  UnmatchedScope,
} from './aggregation-service.js';
import type { ContextReading } from './context-service.js';
import type { CostService } from './cost-service.js';
import type { Comparison, Delta } from './comparison.js';
import type { BudgetReport, Projection } from './budget-service.js';
import type { UsageReport } from './report-service.js';
import type { SetupReport } from './setup-service.js';
import type { DailyGlance } from './glance-service.js';
import type { MorningBrief, SessionReceipt } from './habit-service.js';
import type { GuardDecision } from './budget-guard-service.js';
import type {
  PlanPace,
  PlanUsageReport,
  PlanWindowReport,
  StatusLineReport,
} from './plan-limit-service.js';
import type { ImportResult, PruneResult, VacuumResult } from './lifecycle-service.js';
import {
  breakEvenReadsPerWrite,
  cacheMetrics,
  overallCacheMetrics,
  type CacheMetrics,
} from './cache-metrics.js';
import type { TimeGrain } from '../db/repositories/usage-repository.js';
import type { CounterfactualReport } from './counterfactual-service.js';
import type { PricingRefreshReport, StatusReport } from './usage-service.js';
import type { CommunityPricingState } from '../pricing/index.js';
import { updateCommand, type UpdateInfo } from './update-check.js';
import { VERSION } from '../version.js';
import type { SyncReport } from './sync-service.js';
import type { VerifyReport } from './verify-service.js';

/**
 * Text rendering shared by the CLI and the MCP tools.
 *
 * Presentation only -- no aggregation happens here. Both frontends render through
 * these functions so `ai-usage stats --today` and the `usage_summary` tool cannot
 * describe the same numbers differently.
 */

export function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** Exact count plus a compact hint. Exactness first: rounded-only output is how
 *  `opencode stats` ends up displaying 76.1M for two different real numbers. */
export function tokens(n: number): string {
  const exact = int(n);
  if (Math.abs(n) < 10_000) return exact;
  return `${exact} (${compact(n)})`;
}

export function compact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

export function usd(n: number): string {
  if (n === 0) return '$0.00';
  if (Math.abs(n) < 0.01) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(2)}`;
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Names the models behind a count, capped.
 *
 * A machine that has drifted across a dozen OpenCode models lists all of them
 * otherwise, and the sentence that matters -- "no estimate was attempted" --
 * disappears into the middle of it. The remainder is counted rather than
 * dropped, so nothing is silently hidden; `--json` always carries the full list.
 */
const MAX_NAMED_MODELS = 5;

function namedModels(models: string[] | undefined): string {
  if (!models?.length) return '';
  if (models.length <= MAX_NAMED_MODELS) return `: ${models.join(', ')}`;
  const shown = models.slice(0, MAX_NAMED_MODELS).join(', ');
  return `: ${shown} and ${int(models.length - MAX_NAMED_MODELS)} more`;
}

/**
 * Renders cost as separate buckets, always labelled. Reported and estimated are
 * never added together -- that single blended number is the easiest way to lie
 * with this data.
 */
export function costLines(cost: CostTotals, costService: CostService, indent = '  '): string[] {
  const lines: string[] = [];
  if (cost.reportedRecords > 0) {
    lines.push(
      `${indent}Cost (reported by client, exact): ${usd(cost.reported)}  [${int(cost.reportedRecords)} records]`,
    );
  }
  if (cost.estimatedRecords > 0) {
    lines.push(
      `${indent}Cost (estimated, API-equivalent):  ${usd(cost.estimated)}  [${int(cost.estimatedRecords)} records]`,
    );
  }
  if (cost.unavailableRecords > 0) {
    lines.push(
      `${indent}Cost unavailable for ${int(cost.unavailableRecords)} record(s) (no price for that model).`,
    );
  }
  // Said out loud because otherwise it is invisible: a client that reports its
  // own cost files $0 for a model nobody has priced, which reads exactly like a
  // free model. The count above cannot show it -- those records are `reported`.
  if (cost.unpricedRecords !== undefined && cost.unpricedRecords > 0) {
    lines.push(
      `${indent}No estimate attempted for ${int(cost.unpricedRecords)} record(s) -- ` +
        `no price in table ${costService.pricingVersion} for that model` +
        `${namedModels(cost.unpricedModels)}. ` +
        `Any $0 above covers only what was reported, not those records.`,
    );
  }
  if (cost.reportedRecords === 0 && cost.estimatedRecords === 0 && cost.unavailableRecords === 0) {
    lines.push(`${indent}Cost: no records in this period.`);
  }
  if (cost.estimatedRecords > 0) {
    lines.push(`${indent}Note: ${costService.estimatedCostLabel()}`);
  }
  return lines;
}

/**
 * The derived cache figures, printed beside the raw counts.
 *
 * Cache-read is the overwhelming majority of tokens on any real machine, and the
 * raw counts alone cannot say whether that is a cache paying for itself or a
 * write premium being burnt on sessions too short to reuse it.
 */
export function cacheLines(
  metrics: CacheMetrics,
  costService: CostService,
  indent = '  ',
): string[] {
  if (metrics.cachedInputShare !== undefined) {
    return [
      `${indent}Cached input:      ${(metrics.cachedInputShare * 100).toFixed(2)}% of prompt tokens`,
      `${indent}                   No hit rate or reads per write: this client's cache has no ` +
        'write step to measure reuse against.',
    ];
  }
  if (metrics.hitRate === undefined) return [];

  const left = metrics.excludedClients?.length
    ? `  (${metrics.excludedClients.join(', ')} left out: no cache-write step)`
    : '';
  const lines = [`${indent}Cache hit rate:    ${(metrics.hitRate * 100).toFixed(2)}%${left}`];
  if (metrics.readsPerWrite !== undefined) {
    lines.push(
      `${indent}Reads per write:   ${metrics.readsPerWrite.toFixed(1)}  ` +
        `(1 write : ${metrics.readsPerWrite.toFixed(1)} reads)`,
    );
    const breakEven = breakEvenReadsPerWrite(costService.table.cacheMultipliers);
    if (breakEven) {
      const worst = Math.max(breakEven.write5m, breakEven.write1h);
      lines.push(
        `${indent}                   Break-even is ${breakEven.write5m.toFixed(2)} reads per ` +
          `5-minute write and ${breakEven.write1h.toFixed(2)} per 1-hour write, so this cache ` +
          `is ${metrics.readsPerWrite >= worst ? 'paying for itself' : 'NOT clearly paying for itself'}.`,
      );
    }
  } else {
    lines.push(`${indent}Reads per write:   n/a -- nothing was written to cache in this period.`);
  }
  return lines;
}

export function tokenLines(row: AggregateRow, indent = '  '): string[] {
  return [
    `${indent}Input:        ${tokens(row.inputTokens)}`,
    `${indent}Output:       ${tokens(row.outputTokens)}`,
    `${indent}Cache read:   ${tokens(row.cacheReadTokens)}`,
    `${indent}Cache write:  ${tokens(row.cacheWriteTokens)}`,
    `${indent}Reasoning:    ${tokens(row.reasoningTokens)}`,
    `${indent}Total:        ${tokens(row.totalTokens)}`,
  ];
}

/**
 * What this page is a page OF, and how to get the next one.
 *
 * A bare `--limit 5` says nothing about the other 275 rows, so "the top 5" was
 * indistinguishable from "all 5 there are". This line makes the difference
 * visible, and gives a caller the exact flag to walk the rest.
 */
export function pageLines(info: PageInfo, noun: string): string[] {
  const lines: string[] = [];
  const shown = info.limit === undefined ? info.total - info.offset : undefined;
  const count = shown ?? Math.min(info.limit as number, Math.max(0, info.total - info.offset));

  if (info.limit === undefined && info.offset === 0) {
    lines.push(`Showing all ${int(info.total)} ${noun}, sorted by ${info.sort}.`);
  } else {
    lines.push(
      `Showing ${int(count)} of ${int(info.total)} ${noun} ` +
        `(offset ${int(info.offset)}), sorted by ${info.sort}.`,
    );
  }
  if (info.hasMore && info.nextOffset !== undefined) {
    lines.push(`More available: re-run with --offset ${int(info.nextOffset)} for the next page.`);
  }
  // The trap that makes a cost sort quietly wrong if unsaid.
  if (info.rowsWithoutSortValue > 0 && info.sort.endsWith('-cost')) {
    const basis = info.sort === 'reported-cost' ? 'reported' : 'estimated';
    lines.push(
      `NOTE: ${int(info.rowsWithoutSortValue)} of those ${noun} carry no ${basis} cost at all, ` +
        `so they sort as $0. They are not cheap -- they are priced on the other basis, or not ` +
        `priced at all. Reported and estimated cost are never summed, so no single ordering ` +
        `can rank both.`,
    );
  }
  return lines;
}

/**
 * Scope values that match nothing anywhere in the database.
 *
 * Without this, a typo answers "No usage records for this period" and exits 0,
 * which is indistinguishable from a genuinely quiet period.
 */
export function unmatchedScopeLines(scope: UnmatchedScope | undefined): string[] {
  if (!scope) return [];
  const lines: string[] = [];
  const say = (label: string, values: string[] | undefined, hint: string) => {
    if (!values?.length) return;
    lines.push(
      `WARNING: no record anywhere in this database has ${label} ${values.map((v) => `"${v}"`).join(', ')}. ` +
        `An empty result below is that, not a quiet period. ${hint}`,
    );
  };
  say('model', scope.models, 'Run `ai-usage models` to see the ids actually present.');
  say('project', scope.projectPaths, 'Run `ai-usage projects` to see the paths actually present.');
  say('client', scope.clients, `Known clients are ${CLIENT_IDS.join(', ')}.`);
  return lines;
}

function subagentNote(
  report: { includeSubagents: boolean },
  turnKinds?: { main: number; subagent: number },
): string {
  if (report.includeSubagents) {
    const extra = turnKinds
      ? ` (${int(turnKinds.main)} main + ${int(turnKinds.subagent)} subagent turns)`
      : '';
    return `Subagent/sidechain turns: INCLUDED${extra}.`;
  }
  return 'Subagent/sidechain turns: EXCLUDED (main-thread turns only).';
}

export function formatSummary(report: SummaryReport, costService: CostService): string {
  const out: string[] = [];
  out.push(`Usage summary -- ${report.period.label}`);
  out.push(subagentNote(report, report.turnKinds));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');

  if (report.overall.records === 0) {
    out.push('No usage records for this period.');
    out.push('If you expected data here, run `ai-usage sync` and then `ai-usage status`.');
    return out.join('\n');
  }

  out.push(`Records: ${int(report.overall.records)}   Sessions: ${int(report.overall.sessions)}`);
  if (report.overall.firstTimestamp && report.overall.lastTimestamp) {
    out.push(`Range:   ${report.overall.firstTimestamp} -> ${report.overall.lastTimestamp}`);
  }
  out.push('');
  out.push('Tokens (all clients):');
  out.push(...tokenLines(report.overall));
  out.push(...cacheLines(overallCacheMetrics(report.overall, report.byClient), costService));
  out.push('');
  out.push(...costLines(report.overall.cost, costService));
  if (report.comparison) out.push(...comparisonLines(report.comparison));

  out.push('');
  out.push('By client:');
  for (const client of report.byClient) {
    out.push(
      `  ${client.key}  --  ${int(client.records)} records, ${int(client.sessions)} sessions`,
    );
    out.push(...tokenLines(client, '    '));
    out.push(...cacheLines(cacheMetrics(client, client.key), costService, '    '));
    out.push(...costLines(client.cost, costService, '    '));
    out.push('');
  }
  return out.join('\n').trimEnd();
}

export function formatModels(report: ModelReport, costService: CostService): string {
  const out: string[] = [];
  out.push(`Usage by model -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');
  if (report.models.length === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }
  for (const model of report.models) {
    out.push(`${model.key}  --  ${int(model.records)} records, ${int(model.sessions)} sessions`);
    out.push(...tokenLines(model, '  '));
    out.push(...costLines(model.cost, costService, '  '));
    out.push('');
  }
  out.push(
    `Total across ${int(report.models.length)} model(s): ${tokens(report.overall.totalTokens)} tokens`,
  );
  out.push(...pageLines(report.page, 'models'));
  return out.join('\n');
}

/**
 * A signed figure, so a delta reads as a direction rather than a quantity.
 * `+0` and `-0` both render as `0`: nothing changed is not a direction.
 */
export function signed(n: number, render: (v: number) => string = int): string {
  if (n === 0) return render(0);
  return n > 0 ? `+${render(n)}` : `-${render(Math.abs(n))}`;
}

/**
 * `undefined` renders as "n/a", never as 100% or Infinity: there is no
 * percentage change from zero. Going from $0 to $5 is a new thing happening,
 * not a rise of any particular size.
 */
export function percent(ratio: number | undefined): string {
  if (ratio === undefined) return 'n/a, previous was zero';
  return `${signed(ratio * 100, (v) => v.toFixed(1))}%`;
}

function comparisonLines(comparison: Comparison): string[] {
  const d = comparison.delta;
  const row = (label: string, change: Delta, render: (v: number) => string = int): string =>
    `  ${`${label}:`.padEnd(18)}${signed(change.absolute, render).padStart(16)}   ${percent(change.ratio)}`;

  const out: string[] = [
    '',
    `Compared with ${comparison.previous.label}`,
    `  (${comparison.previous.since} -> ${comparison.previous.until})`,
    '',
    row('Records', d.records),
    row('Sessions', d.sessions),
    row('Total tokens', d.totalTokens),
    row('Cache read', d.cacheReadTokens),
  ];
  // The two cost bases are deltaed separately and never summed, exactly as they
  // are reported. A single "spend is up $40" across both would be the same lie
  // in motion.
  if (comparison.previousTotals.cost.reportedRecords > 0 || d.reportedCost.absolute !== 0) {
    out.push(row('Cost (reported)', d.reportedCost, usd));
  }
  if (comparison.previousTotals.cost.estimatedRecords > 0 || d.estimatedCost.absolute !== 0) {
    out.push(row('Cost (estimated)', d.estimatedCost, usd));
  }
  for (const caveat of comparison.caveats) out.push(`  Note: ${caveat}`);
  return out;
}

const GRAIN_NOUN: Record<TimeGrain, { one: string; many: string; title: string }> = {
  hour: { one: 'hour', many: 'hours', title: 'Usage by hour' },
  day: { one: 'day', many: 'days', title: 'Usage by day' },
  'hour-of-day': { one: 'hour', many: 'hours of the day', title: 'Usage by hour of day' },
};

/** Compact one line per bucket. Reported and estimated costs stay separate, as everywhere else. */
export function formatDaily(report: DailyReport): string {
  const noun = GRAIN_NOUN[report.grain];
  const out: string[] = [];
  out.push(`${noun.title} -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');
  if (report.overall.records === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }

  const active = report.days.filter((d) => d.records > 0);
  for (const bucket of report.days) {
    const cost: string[] = [];
    if (bucket.cost.reportedRecords > 0) cost.push(`reported ${usd(bucket.cost.reported)}`);
    if (bucket.cost.estimatedRecords > 0) cost.push(`estimated ${usd(bucket.cost.estimated)}`);
    const label = report.grain === 'hour-of-day' ? `${bucket.key}:00` : bucket.key;
    out.push(
      `${label}  ${int(bucket.records).padStart(6)} turns  total ${tokens(bucket.totalTokens)}` +
        (cost.length ? `  (${cost.join(', ')})` : '') +
        // A constructed zero is marked, so a reader can tell "nothing happened"
        // from "nothing was recorded" without going to the JSON.
        (bucket.zeroFilled ? '   --' : ''),
    );
  }
  out.push('');
  out.push(
    `Total across ${int(active.length)} active of ${int(report.days.length)} ${noun.many} shown: ` +
      `${tokens(report.overall.totalTokens)} tokens`,
  );
  if (report.days.length > active.length) {
    out.push(
      report.grain === 'hour-of-day'
        ? `Rows marked -- had no recorded activity on any day in this period.`
        : `Rows marked -- had no recorded activity. They are shown so the gaps in the series ` +
            `are visible; a trend read from active ${noun.many} alone puts them side by side and ` +
            `turns an ordinary one into an apparent spike.`,
    );
  }
  if (report.zeroFillNote) out.push(report.zeroFillNote);
  out.push(
    report.grain === 'hour-of-day'
      ? 'Hours are local, aggregated across every day in the period.'
      : `Buckets are local ${noun.many}, matching the period filter.`,
  );
  return out.join('\n');
}

/**
 * A tidy row set, one row per combination of the requested axes.
 *
 * Rendered as a table rather than the nested blocks the single-axis reports use,
 * because the whole point is to scan one dimension against another -- which
 * nested blocks make impossible.
 *
 * Cost columns show `--`, never `$0.00`, where a row has no records on that
 * basis. A rendered $0 would say "this cost nothing", which is a different claim
 * from "nothing here is priced this way".
 */
export function formatBreakdown(report: BreakdownReport): string {
  const out: string[] = [];
  out.push(`Usage breakdown: ${report.axes.join(' x ')} -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');

  if (report.rows.length === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }

  const headers = [...report.axes, 'turns', 'total tokens', 'reported', 'estimated'];
  const body = report.rows.map((row) => [
    ...report.axes.map((axis) => row.keys[axis] ?? '(unknown)'),
    int(row.records),
    int(row.totalTokens),
    row.cost.reportedRecords > 0 ? usd(row.cost.reported) : '--',
    row.cost.estimatedRecords > 0 ? usd(row.cost.estimated) : '--',
  ]);

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...body.map((r) => (r[i] ?? '').length)),
  );
  // Axis values read left-aligned; every number reads right-aligned, so columns
  // of figures line up on their last digit.
  const pad = (value: string, i: number) =>
    i < report.axes.length
      ? value.padEnd(widths[i] as number)
      : value.padStart(widths[i] as number);

  out.push(headers.map(pad).join('  '));
  out.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of body) out.push(row.map(pad).join('  ').trimEnd());

  out.push('');
  out.push(...pageLines(report.page, 'rows'));
  out.push(
    'Combinations with no activity are absent rather than listed as zero: a project x day ' +
      'grid is mostly empty, and filling it would bury the rows that matter.',
  );
  out.push(
    'A `--` in a cost column means no record in that row is priced on that basis. It is not $0.',
  );
  return out.join('\n');
}

export function formatProjects(report: ProjectReport, costService: CostService): string {
  const out: string[] = [];
  out.push(`Usage by project -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');
  if (report.projects.length === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }
  for (const project of report.projects) {
    out.push(
      `${project.key}  --  ${int(project.records)} records, ${int(project.sessions)} sessions`,
    );
    out.push(...tokenLines(project, '  '));
    out.push(...costLines(project.cost, costService, '  '));
    out.push('');
  }
  out.push(
    `Total across ${int(report.projects.length)} project(s): ${tokens(report.overall.totalTokens)} tokens`,
  );
  out.push(...pageLines(report.page, 'projects'));
  out.push(
    'A project is the working directory the turn ran in. Turns whose project could not be ' +
      'resolved are grouped as (unknown) rather than dropped.',
  );
  return out.join('\n');
}

export function formatClients(report: ClientReport, costService: CostService): string {
  const out: string[] = [];
  out.push(`Usage by client -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push(...unmatchedScopeLines(report.unmatchedScope));
  out.push('');
  if (report.clients.length === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }
  for (const client of report.clients) {
    out.push(`${client.key}  --  ${int(client.records)} records, ${int(client.sessions)} sessions`);
    out.push(...tokenLines(client, '  '));
    out.push(...cacheLines(cacheMetrics(client, client.key), costService, '  '));
    out.push(...costLines(client.cost, costService, '  '));
    out.push('');
  }
  out.push(
    'Reported and estimated costs are listed separately on purpose and must not be added ' +
      'together: OpenCode reports what it actually charged, while the Claude Code and Codex ' +
      'figures are list-price equivalents.',
  );
  return out.join('\n');
}

/**
 * Claude Code writes `HEAD` whenever it cannot name a branch: mostly a session
 * started outside a git repo (or before its first commit), and only sometimes a
 * detached checkout. The stored value cannot tell these apart, so none is claimed.
 */
const NO_BRANCH = 'no branch';
const branchName = (b: string) => (b === 'HEAD' ? NO_BRANCH : b);

export function formatSessions(page: Page<SessionRow>, costService: CostService): string {
  const sessions = page.rows;
  if (sessions.length === 0) {
    return page.total === 0
      ? 'No sessions recorded. Run `ai-usage sync` first.'
      : `No sessions at offset ${int(page.offset)}; there are ${int(page.total)} in total.`;
  }
  const out: string[] = [`Sessions (${sessions.length}):`, ''];
  for (const s of sessions) {
    out.push(`${s.sessionId}  [${s.client}]`);
    if (s.title) out.push(`  Title:     ${s.title}`);
    out.push(`  Project:   ${s.projectPath ?? '(unknown)'}`);
    if (s.gitBranch) out.push(`  Branch:    ${branchName(s.gitBranch)}`);
    out.push(`  Models:    ${s.models.length ? s.models.join(', ') : '(unknown)'}`);
    out.push(`  Started:   ${s.startedAt}`);
    out.push(
      `  Duration:  ${duration(s.durationSeconds)}  (${int(s.records)} turns: ${int(s.mainRecords)} main, ${int(s.subagentRecords)} subagent)`,
    );
    out.push(...tokenLines(s, '  '));
    out.push(...costLines(s.cost, costService, '  '));
    out.push('');
  }
  out.push(...pageLines(page, 'sessions'));
  return out.join('\n').trimEnd();
}

export function formatSessionDetail(detail: SessionDetail, costService: CostService): string {
  const s = detail.session;
  const out: string[] = [];
  out.push(`Session ${s.sessionId}`);
  if (s.title) out.push(`  Title:     ${s.title}`);
  out.push(`  Client:    ${s.client}`);
  out.push(`  Project:   ${s.projectPath ?? '(unknown)'}`);
  if (s.gitBranch) out.push(`  Branch:    ${branchName(s.gitBranch)}`);
  out.push(`  Models:    ${s.models.length ? s.models.join(', ') : '(unknown)'}`);
  out.push(`  Started:   ${s.startedAt}`);
  out.push(`  Ended:     ${s.endedAt}`);
  out.push(`  Duration:  ${duration(s.durationSeconds)}`);
  out.push(
    `  Turns:     ${int(s.records)} (${int(s.mainRecords)} main, ${int(s.subagentRecords)} subagent)`,
  );
  out.push('');
  out.push('Tokens:');
  out.push(...tokenLines(s, '  '));
  out.push('');
  out.push(...costLines(s.cost, costService));
  if (s.subagentRecords > 0) {
    out.push('');
    out.push('Main-thread turns only:');
    out.push(...tokenLines(detail.main, '  '));
    out.push('Subagent turns only:');
    out.push(...tokenLines(detail.subagent, '  '));
  }
  if (detail.models.length > 1) {
    out.push('');
    out.push('Per model in this session:');
    for (const m of detail.models) {
      out.push(`  ${m.key}: ${tokens(m.totalTokens)} total, ${int(m.records)} turns`);
    }
  }
  return out.join('\n');
}

/**
 * Spend against a target.
 *
 * The two projections are rendered side by side, never merged. Extrapolating
 * month-end spend by hand meant picking a denominator -- calendar days or active
 * days -- and on a machine used on weekdays only those differ by more than 2x.
 * Showing one would be making that modelling choice silently on the user's
 * behalf; showing both makes the size of the assumption the visible thing.
 */
export function formatBudget(report: BudgetReport): string {
  const out: string[] = [];
  const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

  out.push(`Budget -- ${report.period.label}, ${report.basis} cost basis`);
  out.push('');
  out.push(`  Budget:        ${usd(report.amount).padStart(12)}`);
  out.push(
    `  Spent so far:  ${usd(report.spent).padStart(12)}   ${pct(report.fractionUsed)} of budget`,
  );
  out.push(
    `  ${report.remaining >= 0 ? 'Remaining:    ' : 'OVER BY:      '} ` +
      `${usd(Math.abs(report.remaining)).padStart(12)}`,
  );
  out.push(
    `  Elapsed:       ${`${report.elapsed.days.toFixed(1)} of ${report.elapsed.totalDays} days`.padStart(12)}` +
      `   ${pct(report.elapsed.fraction)} of period`,
  );
  out.push('');

  out.push('Run rate and projection to period end:');
  const line = (label: string, p: Projection, denominator: string) =>
    `  ${label.padEnd(18)} ${usd(p.ratePerDay).padStart(10)}/day  ->  ${usd(p.projected).padStart(11)}` +
    (p.overBy !== undefined ? `   OVER by ${usd(p.overBy)}` : '   within budget') +
    `\n  ${' '.repeat(18)} (over ${denominator})`;
  out.push(
    line(
      'Per calendar day',
      report.projections.perCalendarDay,
      `${report.elapsed.days.toFixed(1)} elapsed calendar days`,
    ),
  );
  out.push(
    line(
      'Per active day',
      report.projections.perActiveDay,
      `${int(report.activeDays)} day(s) with any recorded activity`,
    ),
  );

  out.push('');
  for (const caveat of report.caveats) out.push(`Note: ${caveat}`);
  return out.join('\n');
}

export function formatPrune(result: PruneResult): string {
  const out: string[] = [];
  if (!result.applied) {
    out.push(`DRY RUN -- nothing has been deleted.`);
    out.push('');
    out.push(
      `${int(result.matched)} record(s) are older than ${result.cutoff} and WOULD be removed.`,
    );
    out.push(`${int(result.remaining)} record(s) are in the database now.`);
    out.push('');
    out.push('Re-run with --yes to actually delete them. This cannot be undone: the records');
    out.push("come from your coding agents' own files, and `ai-usage sync --full` restores only");
    out.push('what those files still contain -- a client that has rotated its own logs has not');
    out.push('kept them either.');
    return out.join('\n');
  }
  out.push(`Removed ${int(result.removed)} record(s) older than ${result.cutoff}.`);
  out.push(`${int(result.remaining)} record(s) remain.`);
  out.push('');
  out.push(
    'Deleting rows frees pages inside the database but does not shrink the file. Run ' +
      '`ai-usage vacuum` to reclaim the disk.',
  );
  return out.join('\n');
}

export function formatVacuum(result: VacuumResult): string {
  if (result.bytesBefore === undefined || result.bytesAfter === undefined) {
    return 'Database compacted. (No file to measure -- this database is in memory.)';
  }
  const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(2)} MB`;
  const reclaimed = result.reclaimedBytes ?? 0;
  return [
    `Database compacted.`,
    `  Before:    ${mb(result.bytesBefore)}`,
    `  After:     ${mb(result.bytesAfter)}`,
    reclaimed > 0
      ? `  Reclaimed: ${mb(reclaimed)}`
      : `  Reclaimed: nothing -- there was no free space to give back.`,
  ].join('\n');
}

export function formatImport(result: ImportResult): string {
  const out: string[] = [
    `Read ${int(result.read)} row(s); ${int(result.accepted)} accepted, ` +
      `${int(result.rejected.length)} rejected.`,
    `Records: ${int(result.recordsBefore)} -> ${int(result.recordsAfter)} ` +
      `(+${int(result.recordsAfter - result.recordsBefore)} new).`,
  ];
  if (result.accepted > result.recordsAfter - result.recordsBefore) {
    out.push('');
    out.push(
      `${int(result.accepted - (result.recordsAfter - result.recordsBefore))} imported row(s) ` +
        `were already present and updated in place rather than added. Record ids are derived ` +
        `deterministically from source identifiers, so importing the same data twice -- or ` +
        `merging two machines that both saw a turn -- cannot double count it.`,
    );
  }
  if (result.rejected.length > 0) {
    out.push('');
    out.push('Rejected rows (nothing from these was imported):');
    for (const rejection of result.rejected.slice(0, 20)) {
      out.push(`  line ${int(rejection.line)}: ${rejection.reason}`);
    }
    if (result.rejected.length > 20) {
      out.push(`  ... and ${int(result.rejected.length - 20)} more.`);
    }
  }
  return out.join('\n');
}

export function formatStatus(status: StatusReport, update?: UpdateInfo | null): string {
  const out: string[] = [];
  out.push('ai-usage status');
  out.push('');
  out.push(`Version:        ${update?.current ?? VERSION}`);
  out.push(`Database:       ${status.databasePath}`);
  out.push(`SQLite driver:  ${status.sqliteDriver}`);
  out.push(`Schema version: ${status.schemaVersion}`);
  out.push(`Total records:  ${int(status.totalRecords)}`);
  out.push(`Pricing table:  ${status.pricing.version}  (${status.pricing.provenance})`);
  if (status.pricing.overridePath) {
    // Which of the two override behaviours is in force matters: an overlay still
    // has every built-in price behind it, a replacement has none of them.
    out.push(
      status.pricing.mode === 'replace'
        ? `  REPLACED by:   ${status.pricing.overridePath} (built-in prices are NOT in effect)`
        : `  Overlaid from: ${status.pricing.overridePath}` +
            (status.pricing.baseVersion ? ` (on top of ${status.pricing.baseVersion})` : ''),
    );
  }
  if (status.pricing.community) {
    out.push(`  Community:     ${describeCommunityPricing(status.pricing.community)}`);
  }
  out.push('');
  out.push('Collectors:');
  for (const c of status.collectors) {
    out.push(`  ${c.name} [${c.client}] -- ${c.available ? 'available' : 'UNAVAILABLE'}`);
    if (c.reason) out.push(`    ${c.reason}`);
    out.push(
      `    Records stored: ${int(c.records)}${c.lastRecordAt ? `, newest ${c.lastRecordAt}` : ''}`,
    );
    out.push(`    Last sync:      ${c.lastSyncAt ?? 'never'}`);
    if (c.sourceAhead) {
      const a = c.sourceAhead;
      out.push(
        `    WARNING: ${c.name} last wrote to its data ${duration(Math.round(a.gapMs / 1000))} after the newest turn`,
        `             collected from it (${a.lastRecordAt}; last write ${a.lastWriteAt}),`,
        `             and a sync since then found nothing newer. If you used ${c.name} in`,
        `             that time, it may be writing turns somewhere this version does not`,
        `             read. Update ai-usage; if this persists, open an issue at`,
        `             https://github.com/MohitBansal321/ai-usage-mcp/issues`,
      );
    }
    for (const store of c.stores) {
      const flags = [store.primary ? 'PRIMARY' : 'secondary', store.exists ? 'found' : 'missing'];
      out.push(
        `    - ${store.path} [${flags.join(', ')}]${store.detail ? ` -- ${store.detail}` : ''}`,
      );
    }
    const extras = c.stores.filter((s) => s.exists && !s.primary);
    if (extras.length > 0) {
      out.push(
        `    NOTE: ${extras.length} additional store(s) found, NOT collected by default. Each may be`,
      );
      out.push(
        `          separate history or a stale copy of the primary. Records are keyed by source`,
      );
      out.push(`          record id, so \`--all-stores\` merges them without double counting.`);
    }
  }
  out.push(...describeClaudeIntegrations(status));
  if (status.totalRecords === 0) {
    out.push('');
    out.push('No records stored yet. Run `ai-usage sync`.');
  }
  if (update?.isOutdated) {
    out.push('');
    out.push(
      `Update available: ${update.current} installed, ${update.latest} latest -- ` +
        updateCommand(update.installKind),
    );
    if (update.highlight) out.push(`  New in ${update.latest}: ${update.highlight}`);
  }
  return out.join('\n');
}

/**
 * The status line and the prompt hook, and the entry that turns on whichever is
 * missing. Updating the package cannot add a `settings.json` entry, so this is
 * how someone who upgraded finds out a feature exists at all.
 *
 * Silent for a machine without Claude Code: an OpenCode-only user has nothing to
 * turn on, and a list of missing Claude Code settings would read as a fault.
 */
function describeClaudeIntegrations(status: StatusReport): string[] {
  const it = status.claudeIntegrations;
  const usesClaude = status.collectors.some((c) => c.client === 'claude-code' && c.available);
  if (!usesClaude && !it.statusLine && !it.hook && !it.receiptHook && !it.error) return [];

  const out = ['', `Claude Code integrations (${it.settingsPath}):`];
  if (it.error) {
    out.push(`  Could not read it: ${it.error}`);
    return out;
  }
  const state = (on: boolean) => (on ? 'on' : 'not found');
  out.push(
    `  Status line:  ${state(it.statusLine)} -- plan limits, today's cost, cache and context size`,
  );
  out.push(
    `  Prompt hook:  ${state(it.hook)} -- /compact warning when context is large, morning brief on the first prompt of the day`,
  );
  out.push(`  Receipt hook: ${state(it.receiptHook)} -- one-line receipt when a session ends`);
  if (it.statusLine && it.hook && it.receiptHook) return out;

  out.push('  To turn on what is missing, add to that file (keep the keys already there):');
  if (!it.statusLine) {
    out.push('    "statusLine": { "type": "command", "command": "ai-usage statusline" }');
  }
  if (!it.hook || !it.receiptHook) {
    const events: string[] = [];
    if (!it.hook)
      events.push(
        '"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "ai-usage hook", "timeout": 10 }] }]',
      );
    if (!it.receiptHook)
      events.push(
        '"SessionEnd": [{ "hooks": [{ "type": "command", "command": "ai-usage receipt --hook", "timeout": 10 }] }]',
      );
    out.push(`    "hooks": { ${events.join(', ')} }`);
  }
  // Claude Code merges project settings too, and those are not read here.
  // Most people run only the MCP server, through npx, so `ai-usage` is not on
  // their PATH and the entries above would fail without this.
  out.push('  These run the `ai-usage` command, so it must be on your PATH: npm i -g ai-usage-mcp');
  out.push("  An entry in a project's .claude/settings.json is not checked.");
  return out;
}

/**
 * One line on the community price list: what it priced, or why it priced
 * nothing. "Nothing" has three causes a user would act on differently.
 */
function describeCommunityPricing(community: CommunityPricingState): string {
  if (community.disabledBy) return `off (${community.disabledBy})`;
  if (!community.fetchedAt) {
    return "LiteLLM's price list not downloaded yet -- it is fetched on the next sync or server start";
  }
  const day = community.fetchedAt.slice(0, 10);
  if (community.added.length === 0) {
    return `LiteLLM's price list, fetched ${day}; the built-in tables already price every model in it`;
  }
  return (
    `${community.added.length} model(s) the built-in tables lack, from LiteLLM's price list ` +
    `fetched ${day}: ${community.added.join(', ')}`
  );
}

function repricedLine(repriced: { models: string[]; records: number }): string {
  return (
    `Priced ${int(repriced.records)} stored record(s) that had no price when collected: ` +
    `${repriced.models.join(', ')}.`
  );
}

/**
 * What a price refresh did, or nothing when it did nothing worth saying: a
 * fresh cache or an opt-out is the ordinary state, not news.
 */
export function formatPricingRefresh(refresh: PricingRefreshReport): string[] {
  if (refresh.status === 'failed') {
    return [`Community prices: refresh failed (${refresh.reason}); prices in force are unchanged.`];
  }
  if (refresh.status !== 'updated') return [];
  const out = [`Community prices: downloaded ${int(refresh.models)} Anthropic price(s).`];
  if (refresh.repriced) out.push(repricedLine(refresh.repriced));
  return out;
}

export function formatSyncReport(report: SyncReport, refresh?: PricingRefreshReport): string {
  const out: string[] = [
    `Sync finished in ${report.durationMs}ms -- ${int(report.totalRecords)} record(s) written.`,
  ];
  if (report.repriced) out.push(repricedLine(report.repriced));
  if (refresh) out.push(...formatPricingRefresh(refresh));
  out.push('');
  for (const r of report.results) {
    out.push(
      `${r.collector} [${r.client}] -- ${r.available ? 'ok' : 'skipped'} (${r.durationMs}ms)`,
    );
    if (r.reason) out.push(`  ${r.reason}`);
    out.push(`  Records written: ${int(r.recordsWritten)}`);
    for (const note of r.notes) out.push(`  - ${note}`);
    out.push('');
  }
  return out.join('\n').trimEnd();
}

export function formatVerify(report: VerifyReport): string {
  const out: string[] = [
    'Verification -- our stored totals vs a fresh, independent read of the source data',
    `Comparing activity strictly before ${report.cutoff} (the clients append while we read).`,
    '',
  ];
  for (const client of report.clients) {
    out.push(`== ${client.client} ==`);
    if (!client.available) {
      out.push(`  ${client.reason ?? 'Not available.'}`);
      out.push('');
      continue;
    }
    out.push(
      `  Ours (from local DB): input ${int(client.ours.inputTokens)}, output ${int(client.ours.outputTokens)}, cache-read ${int(client.ours.cacheReadTokens)}, cache-write ${int(client.ours.cacheWriteTokens)}, reasoning ${int(client.ours.reasoningTokens)}${client.ours.cost !== undefined ? `, cost ${usd(client.ours.cost)}` : ''}`,
    );
    if (client.retained) {
      const r = client.retained;
      out.push(
        `  Retained, not compared: ${int(r.sessions)} stored session(s) the source no longer holds ` +
          `(${int(r.records ?? 0)} records; input ${int(r.inputTokens)}, output ${int(r.outputTokens)}, ` +
          `cache-read ${int(r.cacheReadTokens)}, cache-write ${int(r.cacheWriteTokens)}, reasoning ${int(r.reasoningTokens)}).`,
        `           The client deleted its copy after we collected it (Claude Code keeps transcripts for`,
        `           cleanupPeriodDays, default 30), or it lives in a store not read here (try --all-stores).`,
      );
    }
    out.push('');
    for (const grain of client.grains) {
      const verdict = grain.gating === false ? 'INFO    ' : grain.matches ? 'MATCH   ' : 'DIFFERS ';
      out.push(`  ${verdict} ${grain.label}`);
      out.push(
        `           source: input ${int(grain.snapshot.inputTokens)}, output ${int(grain.snapshot.outputTokens)}, ` +
          `cache-read ${int(grain.snapshot.cacheReadTokens)}, cache-write ${int(grain.snapshot.cacheWriteTokens)}, ` +
          `reasoning ${int(grain.snapshot.reasoningTokens)}${grain.snapshot.cost !== undefined ? `, cost ${usd(grain.snapshot.cost)}` : ''}`,
      );
      if (!grain.matches) {
        out.push(
          `           delta:  input ${int(grain.delta.inputTokens)}, output ${int(grain.delta.outputTokens)}, ` +
            `cache-read ${int(grain.delta.cacheReadTokens)}, cache-write ${int(grain.delta.cacheWriteTokens)}, ` +
            `reasoning ${int(grain.delta.reasoningTokens)}`,
        );
      }
      if (grain.note) out.push(`           note:   ${grain.note}`);
      out.push('');
    }
  }
  out.push(
    report.allMatch
      ? 'RESULT: every client reconciles exactly against at least one independent read of its source.'
      : 'RESULT: at least one client does NOT reconcile. Treat its numbers as suspect until resolved.',
  );
  return out.join('\n');
}

/**
 * "These tokens on another model."
 *
 * Deliberately shaped so the comparison cannot be misread as a saving: the
 * actual figure keeps its own basis at the top, every scenario is labelled an
 * estimate, the model that actually ran is marked in the list rather than
 * subtracted from it, and the caveats print with the numbers instead of being
 * left to the README.
 */
export function formatCounterfactual(
  report: CounterfactualReport,
  costService: CostService,
): string {
  const out: string[] = [];
  out.push(`Counterfactual cost -- ${report.period.label}`);
  out.push(subagentNote(report));
  out.push('');

  if (report.overall.records === 0) {
    out.push('No usage records for this period.');
    return out.join('\n');
  }

  out.push(`Records: ${int(report.overall.records)}   Sessions: ${int(report.overall.sessions)}`);
  out.push('');
  out.push('Tokens actually used:');
  out.push(...tokenLines(report.overall, '  '));
  out.push('');
  out.push('What they actually cost:');
  out.push(...costLines(report.overall.cost, costService, '  '));
  out.push('');

  out.push(`Those same tokens, priced at each model's list rates (${report.pricingVersion}):`);
  const width = Math.max(...report.scenarios.map((s) => s.model.length));
  for (const scenario of report.scenarios) {
    const marker = scenario.isActual ? '  <- actually used' : '';
    out.push(
      `  ${scenario.model.padEnd(width)}  ${usd(scenario.estimatedCost).padStart(10)}${marker}`,
    );
    if (scenario.unpricedGroups > 0) {
      out.push(
        `  ${' '.repeat(width)}  (${int(scenario.unpricedGroups)} group(s) could not be priced)`,
      );
    }
  }

  if (report.noCache.length > 0) {
    out.push('');
    out.push('Those same tokens with NO prompt caching at all:');
    const modelWidth = Math.max(...report.noCache.map((s) => s.model.length));
    for (const scenario of report.noCache) {
      out.push(
        `  ${scenario.model.padEnd(modelWidth)}  ${usd(scenario.withoutCache).padStart(11)}` +
          `  vs ${usd(scenario.withCache).padStart(11)} actually estimated` +
          `  ->  cache saved ${usd(scenario.saved)}` +
          (scenario.savedFraction !== undefined
            ? ` (${(scenario.savedFraction * 100).toFixed(1)}%)`
            : ''),
      );
    }
  }

  out.push('');
  for (const caveat of report.caveats) {
    out.push(`Note: ${caveat}`);
  }
  return out.join('\n');
}

export function formatCacheHealth(report: CacheHealthReport, costService: CostService): string {
  const out: string[] = [];
  out.push(`Cache health -- Session ${report.sessionId}`);
  out.push(
    `Turns analyzed: ${int(report.turnsAnalyzed)} ` +
      `(${report.includeSubagents ? 'main and subagent turns, each baselined separately' : 'main turns only'})`,
  );
  if (report.truncated) {
    out.push(
      `Note: only the first ${int(report.turnsAnalyzed)} turns were read; later turns are not analyzed.`,
    );
  }
  out.push('');

  if (report.skippedSubagentTurns > 0) {
    out.push(
      `${int(report.skippedSubagentTurns)} subagent turn(s) not analyzed; ` +
        'set includeSubagents to analyze them (baselined separately from main turns).',
    );
    out.push('');
  }

  if (report.turnsAnalyzed === 0) {
    out.push(
      report.skippedSubagentTurns > 0
        ? 'This session has no main-thread turns -- all of its work ran in subagents.'
        : 'No turns in this session.',
    );
    return out.join('\n');
  }

  out.push('Overall cache metrics:');
  if (report.cachedInputShare !== undefined) {
    out.push(`  Cached input:    ${(report.cachedInputShare * 100).toFixed(2)}% of prompt tokens`);
    out.push('  Hit rate:        n/a (this client has no cache-write step)');
    out.push('  Reads per write: n/a (this client has no cache-write step)');
  } else {
    out.push(
      `  Hit rate:        ${report.hitRate !== undefined ? `${(report.hitRate * 100).toFixed(2)}%` : 'n/a (no cache traffic)'}`,
    );
    out.push(
      `  Reads per write: ${report.readsPerWrite !== undefined ? report.readsPerWrite.toFixed(1) : 'n/a (no cache writes)'}`,
    );
  }
  out.push(`  Total cache reads:  ${tokens(report.summary.totalCacheReads)}`);
  out.push(`  Total cache writes: ${tokens(report.summary.totalCacheWrites)}`);
  out.push('');

  if (report.breaks.length === 0) {
    out.push('No cache breaks detected with current thresholds.');
    out.push('');
    out.push(
      'A cache break is a turn that re-wrote its context prefix instead of reading it back:',
    );
    out.push('cache writes spike AND cache reads fall below half of what the previous turn had');
    out.push('cached. A write spike alone (e.g. reading one large file) is not a break.');
    out.push('Tune with spikeThreshold (default 10x) and minCacheWrites (default 5000).');
    return out.join('\n');
  }

  out.push(`Cache breaks detected: ${report.breaks.length}`);
  out.push(`Max spike ratio: ${report.summary.maxWriteSpikeRatio}x baseline`);
  if (report.summary.estimatedExtraCost !== undefined) {
    out.push(
      `Write premium across breaks (estimated, API-equivalent): ${usd(report.summary.estimatedExtraCost)}`,
    );
  }
  if (report.summary.unpricedBreaks > 0) {
    out.push(
      `Write premium unavailable for ${int(report.summary.unpricedBreaks)} break(s) ` +
        `(no price in table ${costService.pricingVersion} for that model).`,
    );
  }
  out.push('');

  for (const br of report.breaks) {
    out.push(
      `--- Break at turn ${br.turnIndex} (${br.timestamp})${br.turnKind === 'subagent' ? ' [subagent]' : ''} ---`,
    );
    out.push(`  Model:         ${br.model}`);
    out.push(
      `  Cache writes:  ${tokens(br.cacheWriteTokens)}  (baseline ~${int(br.baselineWriteAvg)}, ${br.writeSpikeRatio}x)`,
    );
    out.push(
      `  Cache reads:   ${tokens(br.cacheReadTokens)}  (previous turn had ${tokens(br.previousPrefixTokens)} cached)`,
    );
    out.push(
      `  Write premium: ${br.estimatedExtraCost !== undefined ? `${usd(br.estimatedExtraCost)} (estimated, API-equivalent)` : 'unavailable (model not priced)'}`,
    );
    out.push(`  ${br.explanation}`);
    out.push('');
  }

  if (report.summary.estimatedExtraCost !== undefined) {
    out.push(`Note: ${costService.estimatedCostLabel()}`);
    out.push('');
  }
  out.push('To avoid breaks:');
  out.push('  - Avoid editing CLAUDE.md/AGENTS.md or MCP/tool config mid-session');
  out.push('  - Avoid idling past the 5-minute cache TTL in the middle of a task');
  out.push('  - Avoid switching model or speed mode mid-task; each has its own cache');

  return out.join('\n').trimEnd();
}

const VERDICT_LINE: Record<UsageReport['verdict'], string> = {
  healthy: 'Healthy -- little of this usage went to carrying old context.',
  'some-waste': 'Some waste -- a noticeable share of this usage re-read or rebuilt old context.',
  'high-waste': 'High waste -- a large share of this usage re-read or rebuilt old context.',
  'no-data': 'No usage with an estimate in this period, so there is nothing to weigh.',
};

const pct = (share: number) => `${(share * 100).toFixed(1)}%`;

/**
 * The report a new user runs first: a verdict, where the usage went, and what
 * to change. Shares lead and dollars follow, because on a subscription the
 * dollar figure is not money spent -- it is only the weight the shares use.
 */
export function formatUsageReport(report: UsageReport): string {
  const out: string[] = [`Usage report -- ${report.period}`, ''];
  out.push(
    `${int(report.turns)} turns across ${int(report.sessions)} sessions, ${tokens(report.totalTokens)} tokens.`,
  );
  out.push(`Verdict: ${VERDICT_LINE[report.verdict]}`);
  if (report.verdict === 'no-data') return out.join('\n');

  out.push('');
  out.push(`Where it went (share of usage, weighted by API-equivalent price):`);
  const c = report.contextCarry;
  out.push(
    `  ${pct(c.share).padStart(6)}  re-reading context above ${c.thresholdTokens / 1000}k tokens ` +
      `(${int(c.turns)} turns; largest context ${tokens(c.largestContextTokens)})`,
  );
  const r = report.cacheRebuilds;
  out.push(
    `  ${pct(r.share).padStart(6)}  rebuilding a lost cache (${int(r.count)} times, ` +
      `${int(r.afterIdle)} after an idle break)`,
  );
  out.push(`  ${pct(report.wasteShare).padStart(6)}  total -- avoidable in part, not whole`);

  if (report.actions.length > 0) {
    out.push('');
    out.push('Do this now:');
    for (const action of report.actions) out.push(`  - ${action.message}`);
  }

  out.push('');
  out.push('What to change:');
  report.fixes.forEach((fix, i) => out.push(`  ${i + 1}. ${fix}`));

  if (report.topSessions.length > 0) {
    out.push('');
    out.push('Heaviest sessions:');
    for (const s of report.topSessions) {
      const name = s.title ?? s.sessionId;
      const where = [s.gitBranch ? branchName(s.gitBranch) : undefined, s.client]
        .filter(Boolean)
        .join(', ');
      out.push(`  ${pct(s.share).padStart(6)}  ${name}  [${where}]`);
      out.push(
        `          ${int(s.turns)} turns, peak context ${tokens(s.peakContextTokens)}, ` +
          `${int(s.rebuilds)} cache rebuild(s)  (${s.sessionId})`,
      );
    }
  }

  if (report.topBranches.length > 0) {
    out.push('');
    out.push('By branch:');
    for (const b of report.topBranches) {
      out.push(
        `  ${pct(b.share).padStart(6)}  ${branchName(b.gitBranch)}  ` +
          `(${int(b.sessions)} session(s), ${int(b.turns)} turns)`,
      );
    }
    if (report.topBranches.some((b) => b.gitBranch === 'HEAD')) {
      out.push(
        `  "${NO_BRANCH}": the session started outside a git repo, before its first commit, ` +
          'or on a detached checkout.',
      );
    }
  }

  out.push('');
  out.push(
    `Weight: ${usd(report.weight.estimatedCost)} API-equivalent across ` +
      `${int(report.weight.weightedTurns)} turns. On a subscription that is not money spent.`,
  );
  for (const caveat of report.caveats) out.push(`Note: ${caveat}`);
  return out.join('\n');
}

/**
 * The report as a card its owner can paste in public (`ai-usage report --share`).
 *
 * Anonymised by construction, not by filtering: it is built only from the
 * aggregate shares and counts, so session titles, git branches, project paths
 * and session ids -- all present on the report object -- cannot leak into it,
 * however the report grows. The fixes are restated generically for the same
 * reason: the report's own fix lines can name a session.
 *
 * Shares keep their basis attached. A percentage pasted without "weighted by
 * API-equivalent price" would claim a precision about subscription limits
 * that this package everywhere else refuses to claim.
 */
export function formatShareCard(report: UsageReport): string {
  const out: string[] = [`Where my coding-agent usage went -- ${report.period}`, ''];
  if (report.verdict === 'no-data') {
    out.push('No usage with an estimate in this period, so there is nothing to weigh.');
    return out.join('\n');
  }
  const c = report.contextCarry;
  const r = report.cacheRebuilds;
  out.push(
    `- ${pct(report.wasteShare)} went to re-reading or rebuilding old context ` +
      `(avoidable in part, not whole)`,
  );
  out.push(
    `- ${pct(c.share)} re-reading context above ${c.thresholdTokens / 1000}k tokens ` +
      `(${int(c.turns)} turns; largest context ${tokens(c.largestContextTokens)})`,
  );
  out.push(
    `- ${pct(r.share)} rebuilding a lost prompt cache ` +
      `(${int(r.count)} times, ${int(r.afterIdle)} after an idle break)`,
  );
  out.push(
    `- ${int(report.turns)} turns across ${int(report.sessions)} sessions, ` +
      `${tokens(report.totalTokens)} tokens`,
  );
  out.push('');
  out.push(
    'Shares are weighted by API-equivalent list price -- a relative measure of how ' +
      'heavy each turn was, not money spent.',
  );
  out.push('');
  out.push('Measured locally with ai-usage-mcp (nothing uploaded): npx ai-usage-mcp');
  out.push('https://github.com/MohitBansal321/ai-usage-mcp');
  return out.join('\n');
}

/** `23.5%`, or `40%` for a whole number -- as Claude Code reported it, not padded. */
function planPercent(n: number): string {
  return `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local `HH:MM`. */
function clock(iso: string): string {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Local `Mon, Oct 12 14:20`, for a time that may not be today. */
function dayClock(iso: string): string {
  const day = new Date(iso).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return `${day} ${clock(iso)}`;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function paceLines(pace: PlanPace, resetsAt: string): string[] {
  const lines = [
    `  Pace:        +${pace.percentPerHour.toFixed(1)}%/hour, averaged over ${int(pace.readings)} ` +
      `readings from ${dayClock(pace.from)} to ${clock(pace.to)}`,
  ];
  if (!pace.reachesFullAt) {
    lines.push('               not rising -- no 100% time to project.');
  } else if (pace.fullBeforeReset) {
    lines.push(
      `               -> 100% at ${dayClock(pace.reachesFullAt)}, BEFORE the reset at ` +
        `${clock(resetsAt)}.`,
    );
  } else {
    lines.push(
      `               -> 100% at ${dayClock(pace.reachesFullAt)}, after the reset -- ` +
        'on pace to stay under.',
    );
  }
  return lines;
}

function planWindowLines(w: PlanWindowReport, costService: CostService): string[] {
  const title = `${w.label[0]!.toUpperCase()}${w.label.slice(1)} window`;
  if (w.state === 'none' || !w.latest) return [title, '  No reading recorded yet.'];
  if (w.state === 'reset') {
    return [
      title,
      `  Reset at ${dayClock(w.latest.resetsAt)}. No reading has arrived since, so usage in ` +
        'the new window is unknown -- not 0%.',
      `  The last reading, before the reset: ${planPercent(w.latest.usedPercent)}.`,
    ];
  }
  const lines = [
    title,
    `  Used:        ${planPercent(w.latest.usedPercent).padEnd(8)}last read ${dayClock(w.latest.lastSeenAt)}`,
    `  Resets:      ${dayClock(w.latest.resetsAt)}`,
  ];
  if (w.pace) lines.push(...paceLines(w.pace, w.latest.resetsAt));
  if (w.local && w.windowStart) {
    lines.push(`  This machine's Claude Code turns since ${dayClock(w.windowStart)}:`);
    if (w.local.records === 0) {
      lines.push('    none recorded.');
    } else {
      lines.push(...tokenLines(w.local, '    '));
      lines.push(...costLines(w.local.cost, costService, '    '));
    }
  }
  return lines;
}

export function formatPlanUsage(report: PlanUsageReport, costService: CostService): string {
  const out: string[] = ['Plan limits -- as Claude Code last reported them', ''];
  if (!report.noReadings) {
    for (const w of report.windows) out.push(...planWindowLines(w, costService), '');
  }
  for (const caveat of report.caveats) out.push(`Note: ${caveat}`);
  return out.join('\n');
}

const ANSI = {
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
};

/**
 * One line for Claude Code's status bar.
 *
 * Kept short on purpose -- it shares a row with whatever the terminal is wide
 * enough for -- but never at the price of a blend: an estimated figure says so,
 * and a reported one is a separate segment. Colour marks only the things worth
 * looking up for: a limit past 70% (yellow) or 90% (red), a pace that reaches
 * 100% before the reset, and a cache break in this session.
 */
export function formatStatusLine(
  report: StatusLineReport,
  options: { color?: boolean; now?: Date } = {},
): string {
  const now = options.now ?? new Date();
  const paint = (code: string, text: string) =>
    options.color ? `${code}${text}${ANSI.reset}` : text;
  const segments: string[] = [];

  for (const limit of report.limits) {
    const name = limit.window === 'five_hour' ? '5h' : 'wk';
    const resets = new Date(limit.resetsAt);
    const when = sameLocalDay(resets, now)
      ? clock(limit.resetsAt)
      : `${resets.toLocaleDateString('en-US', { weekday: 'short' })} ${clock(limit.resetsAt)}`;
    const pct = planPercent(limit.usedPercent);
    const level =
      limit.usedPercent >= 90 ? ANSI.red : limit.usedPercent >= 70 ? ANSI.yellow : undefined;
    let text = `${name} ${level ? paint(level, pct) : pct} ${paint(ANSI.dim, `\u21bb${when}`)}`;
    if (limit.fullAt) text += ` ${paint(ANSI.red, `100% by ${clock(limit.fullAt)}`)}`;
    segments.push(text);
  }

  const cost = report.today.cost;
  const today: string[] = [];
  if (cost.estimatedRecords > 0) today.push(`${usd(cost.estimated)} API-eq`);
  // A reported $0 beside an estimate is clutter in a status bar; alone, it is
  // the only figure there is and is shown.
  if (cost.reportedRecords > 0 && (cost.reported > 0 || today.length === 0))
    today.push(`${usd(cost.reported)} reported`);
  if (report.today.records === 0) segments.push('today: no turns yet');
  else if (today.length === 0) segments.push('today: cost n/a');
  else segments.push(`today ${today.join(', ')}`);

  if (report.session) {
    const s = report.session;
    let text = s.hitRate !== undefined ? `cache ${(s.hitRate * 100).toFixed(0)}%` : 'cache';
    if (s.breakCount > 0) {
      const extra =
        s.estimatedExtraCost !== undefined ? ` +${usd(s.estimatedExtraCost)} API-eq` : '';
      text += ` ${paint(ANSI.yellow, `${s.breakCount} break${s.breakCount === 1 ? '' : 's'}${extra}`)}`;
    }
    if (s.hitRate !== undefined || s.breakCount > 0) segments.push(text);
  }

  if (report.budgetGuard) {
    const g = report.budgetGuard;
    const label = `budget ${(g.fractionUsed * 100).toFixed(0)}% of ${usd(g.amount)}`;
    segments.push(paint(g.level === 'over' ? ANSI.red : ANSI.yellow, label));
  }

  if (report.context) {
    const { tokens, level } = report.context;
    const size = `ctx ${contextSize(tokens)}`;
    if (level === 'compact') segments.push(paint(ANSI.red, `${size} \u00b7 compact now`));
    else segments.push(paint(level === 'warn' ? ANSI.yellow : ANSI.green, size));
  }

  return segments.join(' \u00b7 ');
}

/** `77k`, `1.2M`: a status line has no room for the exact count. */
function contextSize(n: number): string {
  if (n < 1_000) return String(n);
  const k = Math.round(n / 1_000);
  if (k < 1_000) return `${k}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * What the UserPromptSubmit hook prints, or undefined when it should stay quiet
 * (below the compact limit; the hook warns only when compacting is advised, and
 * the yellow band is for the status line).
 *
 * `additionalContext` is read by Claude, so it says what the size costs and what
 * to do about it; `systemMessage` is the one line the user sees.
 */
export function formatContextHook(reading: ContextReading | undefined): string | undefined {
  if (!reading || reading.level !== 'compact') return undefined;
  const size = contextSize(reading.tokens);
  const limit = contextSize(reading.compactAt);
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext:
        `ai-usage context watch: this session's context is about ${size} tokens, at or above ` +
        `the ${limit} compact limit. Every turn re-sends the whole conversation, so each ` +
        `further message re-reads all ${size} tokens. Before starting new work, briefly ` +
        `suggest to the user that they run /compact (or /clear if the next task is unrelated ` +
        `to this conversation), then continue with their request.`,
    },
    systemMessage: `ai-usage: context is ${size} tokens (limit ${limit}). Consider /compact before continuing.`,
  });
}

/**
 * What `ai-usage setup` did (or, with --dry-run, would do), file by file.
 * Every entry is named with its outcome -- added, already there, left alone
 * as a conflict, or unreadable -- because setup edits other programs' config
 * and the person running it should never have to guess what changed.
 */
export function formatSetup(report: SetupReport): string {
  const verb = report.undo ? 'setup --undo' : 'setup';
  const out: string[] = [
    `ai-usage ${verb}${report.dryRun ? ' (dry run -- nothing written)' : ''}`,
    '',
  ];
  if (report.clients.length === 0) {
    out.push(
      'No Claude Code or Codex config found on this machine, so nothing was configured.',
      'If you use one of them, name it explicitly: ai-usage setup --client claude-code',
      'or ai-usage setup --client codex.',
    );
    return out.join('\n');
  }
  const clientLabel = { 'claude-code': 'Claude Code', codex: 'Codex' } as const;
  let currentPath = '';
  for (const change of report.changes) {
    if (change.path !== currentPath) {
      currentPath = change.path;
      out.push(`${clientLabel[change.client]} -- ${change.path}`);
    }
    const mark =
      change.action === 'added' || change.action === 'removed'
        ? report.dryRun
          ? 'would ' + (change.action === 'added' ? 'add' : 'remove')
          : change.action
        : change.action;
    out.push(`  ${change.entry}: ${mark} -- ${change.detail}`);
  }
  if (report.notDetected.length > 0) {
    out.push(
      '',
      `Not detected, skipped: ${report.notDetected.map((c) => clientLabel[c]).join(', ')}. ` +
        'Name one with --client to configure it anyway.',
    );
  }
  if (report.backups.length > 0) {
    out.push('', 'Backups of the files changed:');
    for (const backup of report.backups) out.push(`  ${backup}`);
  }
  if (!report.undo && !report.dryRun && !report.failed) {
    out.push(
      '',
      'Restart Claude Code / Codex to pick up the MCP server. Then ask your agent:',
      '  "Where are my tokens going, and what should I change?"',
      'Daily glance any time: ai-usage glance. Undo everything: ai-usage setup --undo.',
    );
  }
  if (report.failed) {
    out.push('', 'Some files could not be read or written; see the errors above.');
  }
  return out.join('\n');
}

/**
 * The daily glance: limit pace, cache hit rate, waste today, one action.
 * Short on purpose -- it is the surface meant to be seen every day, and a
 * wall of text is a report, which is the thing people stop opening.
 */
export function formatGlance(glance: DailyGlance): string {
  const out: string[] = [`Daily glance -- ${glance.date}`, ''];

  for (const w of glance.plan.windows) {
    const name = w.window === 'five_hour' ? '5-hour limit' : 'Weekly limit';
    if (w.state === 'current' && w.latest) {
      let line = `${name}: ${planPercent(w.latest.usedPercent)} used, resets ${dayClock(w.latest.resetsAt)}`;
      if (w.pace?.fullBeforeReset && w.pace.reachesFullAt) {
        line += ` -- at the current pace it hits 100% at ${dayClock(w.pace.reachesFullAt)}, BEFORE the reset`;
      } else if (w.pace?.reachesFullAt) {
        line += ` -- pace reaches 100% at ${dayClock(w.pace.reachesFullAt)}, after the reset`;
      }
      out.push(line);
    } else if (w.state === 'reset') {
      out.push(`${name}: reset, no reading since -- usage in the new window is unknown, not 0%`);
    } else {
      out.push(`${name}: unavailable (no reading recorded yet)`);
    }
  }

  const cost = glance.today.cost;
  const todayParts: string[] = [];
  if (cost.estimatedRecords > 0) todayParts.push(`${usd(cost.estimated)} API-equivalent`);
  if (cost.reportedRecords > 0) todayParts.push(`${usd(cost.reported)} reported`);
  out.push(
    glance.today.records === 0
      ? 'Today: no turns recorded yet'
      : `Today: ${int(glance.today.records)} turns` +
          (todayParts.length > 0 ? `, ${todayParts.join(', ')}` : ', cost unavailable'),
  );

  if (glance.cache.hitRate !== undefined) {
    out.push(
      `Cache hit rate today: ${(glance.cache.hitRate * 100).toFixed(1)}%` +
        (glance.cache.readsPerWrite !== undefined
          ? ` (${glance.cache.readsPerWrite.toFixed(1)} reads per write)`
          : ''),
    );
  } else if (glance.cache.cachedInputShare !== undefined) {
    out.push(
      `Cached input today: ${(glance.cache.cachedInputShare * 100).toFixed(1)}% of prompt tokens`,
    );
  } else {
    out.push('Cache hit rate today: unavailable (no cache traffic recorded)');
  }

  if (glance.waste.verdict === 'no-data') {
    out.push('Waste today: nothing to weigh yet');
  } else {
    out.push(
      `Waste today: ${pct(glance.waste.wasteShare)} of usage ` +
        `(${pct(glance.waste.contextCarryShare)} re-reading long context, ` +
        `${pct(glance.waste.cacheRebuildShare)} rebuilding a lost cache, ` +
        `${int(glance.waste.cacheRebuilds)} rebuild(s))`,
    );
  }

  if (glance.actions.length > 0) {
    out.push('', 'Do this now:');
    for (const action of glance.actions) out.push(`  - ${action.message}`);
  }
  for (const caveat of glance.caveats) out.push(`Note: ${caveat}`);
  return out.join('\n');
}

/** One line, whatever a session title contains. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Cost buckets for a habit line, always labelled, never summed. */
function habitCost(cost: AggregateRow['cost']): string {
  const parts: string[] = [];
  if (cost.estimatedRecords > 0) parts.push(`${usd(cost.estimated)} API-equivalent`);
  if (cost.reportedRecords > 0) parts.push(`${usd(cost.reported)} reported`);
  return parts.length > 0 ? parts.join(', ') : 'cost unavailable';
}

function signedPercent(fraction: number): string {
  const value = fraction * 100;
  return `${value >= 0 ? '+' : ''}${value.toFixed(0)}%`;
}

function receiptAction(receipt: SessionReceipt): string {
  const action = receipt.action;
  if (action) {
    const name = oneLine(action.title ?? action.sessionId.slice(0, 8));
    return action.kind === 'compact-now'
      ? `/compact "${name}" before the next message` +
          (action.estimatedSaving !== undefined
            ? ` (saves ~${usd(action.estimatedSaving)} API-equivalent per turn)`
            : '')
      : `don't resume "${name}" cold -- fresh session or /compact first`;
  }
  if (receipt.waste.verdict === 'no-data')
    return 'nothing priced today yet -- check `ai-usage glance` tomorrow';
  return 'keep compacting around ~100k context, fresh session per task';
}

function receiptPace(receipt: SessionReceipt): string {
  const current = receipt.plan.windows.filter((w) => w.state === 'current' && w.latest);
  const window = current.find((w) => w.window === 'five_hour') ?? current[0];
  if (!window?.latest) return 'limit pace unavailable (no reading recorded)';
  const name = window.window === 'five_hour' ? '5-hour limit' : 'weekly limit';
  let line = `${name} ${planPercent(window.latest.usedPercent)} used`;
  if (window.pace?.fullBeforeReset && window.pace.reachesFullAt)
    line += `, pace hits 100% at ${clock(window.pace.reachesFullAt)} before the reset`;
  else if (window.pace?.reachesFullAt)
    line += `, pace reaches 100% at ${clock(window.pace.reachesFullAt)}, after the reset`;
  else line += `, resets ${dayClock(window.latest.resetsAt)}`;
  return line;
}

/**
 * The session-end receipt: one line -- today's number, yesterday's delta,
 * limit pace, one action. Short enough to read while the terminal closes.
 */
export function formatReceipt(receipt: SessionReceipt): string {
  if (receipt.today.records === 0)
    return (
      `ai-usage receipt -- no turns recorded today; ${receiptPace(receipt)}; ` +
      `next: ${receiptAction(receipt)}.`
    );
  const waste =
    receipt.waste.wasteShare !== undefined
      ? `waste ${pct(receipt.waste.wasteShare)}` +
        (receipt.yesterday.waste.wasteShare !== undefined &&
        receipt.yesterday.wasteDeltaPoints !== undefined
          ? ` (yesterday ${pct(receipt.yesterday.waste.wasteShare)}, ` +
            `${receipt.yesterday.wasteDeltaPoints >= 0 ? '+' : ''}` +
            `${receipt.yesterday.wasteDeltaPoints.toFixed(1)} pts)`
          : ' (no yesterday baseline)')
      : 'waste unavailable (no priced turns today)';
  const tokens =
    `${compact(receipt.today.totalTokens)} tokens in ${int(receipt.today.records)} turns ` +
    `(${habitCost(receipt.today.cost)})` +
    (receipt.yesterday.tokenDelta !== undefined
      ? `, ${signedPercent(receipt.yesterday.tokenDelta)} vs yesterday`
      : '');
  return oneLine(
    `ai-usage receipt -- today ${tokens}; ${waste}; ${receiptPace(receipt)}; ` +
      `next: ${receiptAction(receipt)}.`,
  );
}

/**
 * What the SessionEnd hook prints. Claude Code discards a SessionEnd hook's
 * `systemMessage`, so the receipt also rides `terminalSequence` as an OSC 777
 * desktop notification, which Claude Code emits for events that discard
 * systemMessage. The systemMessage stays for SDK/stream-json surfaces.
 * Terminals without OSC 777 show nothing -- `ai-usage receipt` prints the
 * same line on demand.
 */
export function formatReceiptHook(receipt: SessionReceipt): string {
  const line = formatReceipt(receipt);
  // OSC 777 fields are semicolon-separated and BEL-terminated; neither may
  // appear inside the body.
  // eslint-disable-next-line no-control-regex -- stripping control chars is the point
  const body = line.replace(/[;\u0000-\u001f\u007f]/g, ' ');
  return JSON.stringify({
    systemMessage: line,
    terminalSequence: `\u001b]777;notify;ai-usage receipt;${body}\u0007`,
  });
}

/**
 * The morning brief: one line -- yesterday's number and waste, its biggest
 * cache break, and today's one action.
 */
export function formatMorningBrief(brief: MorningBrief): string {
  const yesterday = brief.yesterday;
  if (yesterday.totals.records === 0)
    return oneLine(`ai-usage morning brief -- no turns recorded yesterday; today: ${brief.action}`);
  const waste =
    yesterday.waste.wasteShare !== undefined
      ? `waste ${pct(yesterday.waste.wasteShare)}`
      : 'waste unavailable (no priced turns)';
  let line =
    `ai-usage morning brief -- yesterday ${compact(yesterday.totals.totalTokens)} tokens ` +
    `in ${int(yesterday.totals.records)} turns (${habitCost(yesterday.totals.cost)}), ${waste}`;
  const biggest = brief.biggestCacheBreak;
  if (biggest) {
    const cause = biggest.explanation.split('Likely cause: ')[1]?.replace(/\.$/, '');
    line +=
      `; biggest cache break ${clock(biggest.timestamp)} rewrote ` +
      `${compact(biggest.cacheWriteTokens)} tokens` +
      (biggest.estimatedExtraCost !== undefined
        ? ` (+${usd(biggest.estimatedExtraCost)} API-equivalent)`
        : ' (extra cost unavailable)') +
      (cause ? ` -- ${cause}` : '');
  } else {
    line += '; no cache break detected yesterday';
  }
  return oneLine(`${line}; today: ${brief.action}`);
}

/**
 * What the prompt hook prints on the first prompt of the day: the brief as a
 * system message for the person, and as additional context so the agent can
 * act on it, merged with any context warning the same prompt produced.
 */
export function formatMorningBriefHook(brief: MorningBrief, contextOutput?: string): string {
  const line = formatMorningBrief(brief);
  let systemMessage = line;
  let additionalContext =
    `${line} Briefly mention this to the user before starting, then continue ` +
    'with their request.';
  if (contextOutput) {
    try {
      const parsed = JSON.parse(contextOutput) as {
        systemMessage?: unknown;
        hookSpecificOutput?: { additionalContext?: unknown };
      };
      if (typeof parsed.systemMessage === 'string')
        systemMessage = `${line}\n${parsed.systemMessage}`;
      if (typeof parsed.hookSpecificOutput?.additionalContext === 'string')
        additionalContext = `${additionalContext}\n${parsed.hookSpecificOutput.additionalContext}`;
    } catch {
      // A context output we cannot parse is dropped, never the brief.
    }
  }
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext },
    systemMessage,
  });
}

/** The budget guard decision, with the warning first when there is one. */
export function formatGuard(decision: GuardDecision): string {
  const out: string[] = [];
  if (decision.warning) out.push(decision.warning, '');
  out.push(`Budget guard: ${decision.level.toUpperCase()} -- ${decision.reason}`);
  out.push(
    `Basis: ${decision.basis} (${decision.basis === 'estimated' ? 'API-equivalent list price; on a subscription this is a shadow price, not a bill' : 'only what clients actually charged; Claude Code and Codex report no cost'}). ` +
      `Warns from ${(decision.warnAt * 100).toFixed(0)}% used or when a pace projection crosses the budget.`,
  );
  return out.join('\n');
}
