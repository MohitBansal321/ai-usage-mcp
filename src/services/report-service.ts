import type { TurnRow, UsageFilter, UsageRepository } from '../db/repositories/usage-repository.js';
import type { ClientId } from '../models/usage-record.js';
import { detectCacheBreaks, writePremiumPricer } from './cache-breaks.js';
import type { CostService } from './cost-service.js';

/** Context above this is carried, not needed: a compacted session restarts well below it. */
export const CARRY_THRESHOLD_TOKENS = 100_000;
/** A session whose context passed this size is named as a compaction candidate. */
const LARGE_CONTEXT_TOKENS = 200_000;
/** Findings smaller than this share of usage are not worth a fix line. */
const MATERIAL_SHARE = 0.05;
const TOP = 5;

export type Verdict = 'healthy' | 'some-waste' | 'high-waste' | 'no-data';

export interface ReportSession {
  sessionId: string;
  client: ClientId;
  title?: string;
  gitBranch?: string;
  projectPath?: string;
  turns: number;
  startedAt: string;
  endedAt: string;
  /** API-equivalent estimate of the session's turns; the weight used for shares. */
  estimatedCost: number;
  share: number;
  /** Largest context any one turn carried (input + cache read + cache write). */
  peakContextTokens: number;
  /** Weight spent re-reading context above {@link CARRY_THRESHOLD_TOKENS}. */
  carryCost: number;
  /** Turns that carried more than the threshold; the denominator of the per-turn saving. */
  carryTurns: number;
  /** Context the session's last turn carried -- what resuming it re-reads first. */
  lastContextTokens: number;
  rebuilds: number;
}

/**
 * One thing to do now, with the measured figure behind it. The `fixes` lines
 * explain a period; an action names a session and a number, so "compact now"
 * can say what compacting saves instead of only advising it in general.
 */
export interface ReportAction {
  kind: 'compact-now' | 'cold-session';
  sessionId: string;
  client: ClientId;
  title?: string;
  /** Context tokens involved: carried above the threshold, or re-written cold. */
  contextTokens: number;
  /**
   * API-equivalent estimate of what the action saves: per further turn for
   * `compact-now` (the session's measured carry cost over its carry turns),
   * once for `cold-session` (the cache-write premium on re-writing the
   * context instead of reading it back). Absent when the model has no price
   * -- unavailable, never zero.
   */
  estimatedSaving?: number;
  /** How the saving was derived, so it can be checked rather than trusted. */
  basis: string;
  /** The instruction itself, ready to show a person or relay through an agent. */
  message: string;
}

export interface ReportBranch {
  gitBranch: string;
  sessions: number;
  turns: number;
  estimatedCost: number;
  share: number;
}

export interface UsageReport {
  period: string;
  turns: number;
  sessions: number;
  totalTokens: number;
  /**
   * The weight every share is a share OF: the API-equivalent estimate of the
   * turns that have one. On a subscription this is not money spent; it is a
   * relative measure of how heavy each turn was (model, token class, cache tier).
   */
  weight: { estimatedCost: number; weightedTurns: number; unweightedTurns: number };
  contextCarry: {
    thresholdTokens: number;
    estimatedCost: number;
    share: number;
    /** Turns that carried more than the threshold. */
    turns: number;
    sessionsOverLarge: number;
    largestContextTokens: number;
  };
  cacheRebuilds: {
    count: number;
    afterIdle: number;
    estimatedCost: number;
    share: number;
    /** Rebuilds on a model with no price, excluded from estimatedCost. */
    unpriced: number;
  };
  /** Context carry plus cache rebuilds, as a share of the weight. Avoidable in part, not whole. */
  wasteShare: number;
  verdict: Verdict;
  /** Session-level actions worth taking now, most valuable first. May be empty. */
  actions: ReportAction[];
  topSessions: ReportSession[];
  topBranches: ReportBranch[];
  fixes: string[];
  caveats: string[];
}

interface SessionAcc {
  sessionId: string;
  client: ClientId;
  turns: TurnRow[];
  estimatedCost: number;
  peak: number;
  carry: number;
  carryTurns: number;
  lastContext: number;
  gitBranch?: string;
  projectPath?: string;
}

/**
 * Where a period's usage went, and how much of it did no new work.
 *
 * Two kinds of waste are measured, both from token counts alone:
 *  - **context carry**: every message re-sends the whole conversation, so a turn
 *    at 300k context re-reads 300k tokens to do one step of work. The part above
 *    {@link CARRY_THRESHOLD_TOKENS} is what compacting earlier would not have
 *    carried.
 *  - **cache rebuilds**: turns where the cached prefix was lost and the whole
 *    context was re-written at cache-write rates (see `detectCacheBreaks`).
 *
 * Neither is claimed as wholly avoidable -- some tasks need a large context --
 * and the report says so.
 */
export class ReportService {
  constructor(
    private readonly repo: UsageRepository,
    private readonly costService: CostService,
  ) {}

  report(filter: UsageFilter, period: string): UsageReport {
    const sessions: SessionAcc[] = [];
    let current: SessionAcc | undefined;
    let turns = 0;
    let totalTokens = 0;
    let weighted = 0;
    let weightedTurns = 0;
    let carryCost = 0;
    let carryTurns = 0;
    let largest = 0;

    for (const turn of this.repo.eachTurn(filter)) {
      if (!current || current.sessionId !== turn.sessionId || current.client !== turn.client) {
        current = {
          sessionId: turn.sessionId,
          client: turn.client,
          turns: [],
          estimatedCost: 0,
          peak: 0,
          carry: 0,
          carryTurns: 0,
          lastContext: 0,
        };
        sessions.push(current);
      }
      current.turns.push(turn);
      if (turn.gitBranch) current.gitBranch = turn.gitBranch;
      if (turn.projectPath) current.projectPath = turn.projectPath;
      turns += 1;
      totalTokens += turn.totalTokens;

      const context = turn.inputTokens + turn.cacheReadTokens + turn.cacheWriteTokens;
      current.peak = Math.max(current.peak, context);
      current.lastContext = context;
      largest = Math.max(largest, context);

      if (turn.estimatedCost === undefined) continue;
      weighted += turn.estimatedCost;
      weightedTurns += 1;
      current.estimatedCost += turn.estimatedCost;

      if (context > CARRY_THRESHOLD_TOKENS) {
        carryTurns += 1;
        const carried = Math.min(turn.cacheReadTokens, context - CARRY_THRESHOLD_TOKENS);
        const cost = this.costService.estimate({
          model: turn.model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: carried,
          ...(turn.speed ? { speed: turn.speed } : {}),
          promptTokens: context,
        }).estimatedCost;
        if (cost !== undefined) {
          carryCost += cost;
          current.carry += cost;
          current.carryTurns += 1;
        }
      }
    }

    const pricer = writePremiumPricer(this.costService);
    const rebuildsBySession = new Map<SessionAcc, number>();
    let rebuildCount = 0;
    let rebuildIdle = 0;
    let rebuildCost = 0;
    let rebuildUnpriced = 0;
    for (const s of sessions) {
      const breaks = detectCacheBreaks(s.turns, {}, pricer);
      rebuildsBySession.set(s, breaks.length);
      rebuildCount += breaks.length;
      for (const b of breaks) {
        if (b.idleMs > 5 * 60 * 1000) rebuildIdle += 1;
        if (b.estimatedExtraCost === undefined) rebuildUnpriced += 1;
        else rebuildCost += b.estimatedExtraCost;
      }
    }

    const share = (x: number) => (weighted > 0 ? x / weighted : 0);
    const wasteShare = share(carryCost + rebuildCost);
    const verdict: Verdict =
      weighted === 0
        ? 'no-data'
        : wasteShare < 0.15
          ? 'healthy'
          : wasteShare < 0.35
            ? 'some-waste'
            : 'high-waste';

    const topSessions = [...sessions]
      .sort((a, b) => b.estimatedCost - a.estimatedCost)
      .slice(0, TOP)
      .filter((s) => s.estimatedCost > 0)
      .map((s): ReportSession => {
        const first = s.turns[0];
        const last = s.turns[s.turns.length - 1];
        const title = this.repo.sessionTitle(s.client, s.sessionId);
        return {
          sessionId: s.sessionId,
          client: s.client,
          ...(title ? { title } : {}),
          ...(s.gitBranch ? { gitBranch: s.gitBranch } : {}),
          ...(s.projectPath ? { projectPath: s.projectPath } : {}),
          turns: s.turns.length,
          startedAt: first?.timestamp ?? '',
          endedAt: last?.timestamp ?? '',
          estimatedCost: s.estimatedCost,
          share: share(s.estimatedCost),
          peakContextTokens: s.peak,
          carryCost: s.carry,
          carryTurns: s.carryTurns,
          lastContextTokens: s.lastContext,
          rebuilds: rebuildsBySession.get(s) ?? 0,
        };
      });

    const branches = new Map<string, ReportBranch>();
    for (const s of sessions) {
      if (!s.gitBranch || s.estimatedCost === 0) continue;
      const b = branches.get(s.gitBranch) ?? {
        gitBranch: s.gitBranch,
        sessions: 0,
        turns: 0,
        estimatedCost: 0,
        share: 0,
      };
      b.sessions += 1;
      b.turns += s.turns.length;
      b.estimatedCost += s.estimatedCost;
      branches.set(s.gitBranch, b);
    }
    const topBranches = [...branches.values()]
      .map((b) => ({ ...b, share: share(b.estimatedCost) }))
      .sort((a, b) => b.estimatedCost - a.estimatedCost)
      .slice(0, TOP);

    const sessionsOverLarge = sessions.filter((s) => s.peak > LARGE_CONTEXT_TOKENS);
    const report: UsageReport = {
      period,
      turns,
      sessions: sessions.length,
      totalTokens,
      weight: {
        estimatedCost: weighted,
        weightedTurns,
        unweightedTurns: turns - weightedTurns,
      },
      contextCarry: {
        thresholdTokens: CARRY_THRESHOLD_TOKENS,
        estimatedCost: carryCost,
        share: share(carryCost),
        turns: carryTurns,
        sessionsOverLarge: sessionsOverLarge.length,
        largestContextTokens: largest,
      },
      cacheRebuilds: {
        count: rebuildCount,
        afterIdle: rebuildIdle,
        estimatedCost: rebuildCost,
        share: share(rebuildCost),
        unpriced: rebuildUnpriced,
      },
      wasteShare,
      verdict,
      actions: [],
      topSessions,
      topBranches,
      fixes: [],
      caveats: [],
    };
    report.actions = this.actionsFor(sessions, (s) =>
      this.repo.sessionTitle(s.client, s.sessionId),
    );
    report.fixes = fixesFor(report, sessionsOverLarge, (s) =>
      this.repo.sessionTitle(s.client, s.sessionId),
    );
    report.caveats = caveatsFor(report);
    return report;
  }

  /**
   * The two actions a report can honestly price from its own measurements.
   *
   * `compact-now`: a session still carrying a large context re-reads the part
   * above the threshold on every further turn. The saving per turn is the
   * session's measured carry cost divided by its carry turns -- an average of
   * what those turns actually cost, not a projection from a rate card. Only
   * sessions active in the last day qualify: advising /compact on a session
   * from last week is advice about a window nobody has open.
   *
   * `cold-session`: a large session whose last turn is older than the
   * 5-minute cache TTL will re-write its whole context at cache-write prices
   * if resumed. The saving from starting fresh (or compacting first) is that
   * write premium, priced the same way `cache_health` prices a break that
   * already happened. Sessions idle for over a day are history, not a
   * decision anyone is about to make, so they are left out.
   */
  private actionsFor(
    sessions: SessionAcc[],
    titleOf: (s: SessionAcc) => string | undefined,
    now = new Date(),
  ): ReportAction[] {
    const actions: ReportAction[] = [];
    const DAY_MS = 24 * 60 * 60 * 1000;
    const CACHE_TTL_MS = 5 * 60 * 1000;
    for (const s of sessions) {
      const last = s.turns[s.turns.length - 1];
      if (!last) continue;
      const idleMs = now.getTime() - new Date(last.timestamp).getTime();
      if (idleMs < 0 || idleMs > DAY_MS) continue;
      const title = titleOf(s);
      const name = title ?? s.sessionId.slice(0, 8);
      const carried = s.lastContext - CARRY_THRESHOLD_TOKENS;
      if (carried <= 0) continue;

      if (idleMs <= CACHE_TTL_MS) {
        const perTurn = s.carryTurns > 0 ? s.carry / s.carryTurns : undefined;
        actions.push({
          kind: 'compact-now',
          sessionId: s.sessionId,
          client: s.client,
          ...(title ? { title } : {}),
          contextTokens: carried,
          ...(perTurn !== undefined ? { estimatedSaving: perTurn } : {}),
          basis:
            `measured carry cost of this session over its ${s.carryTurns} turn(s) above ` +
            `${CARRY_THRESHOLD_TOKENS / 1000}k context, averaged per turn; API-equivalent ` +
            'list price, not money spent on a subscription',
          message:
            `Compact now: "${name}" is carrying ${Math.round(s.lastContext / 1000)}k tokens of ` +
            `context, so every further message re-reads ~${Math.round(carried / 1000)}k tokens ` +
            `above the ${CARRY_THRESHOLD_TOKENS / 1000}k a compacted session needs` +
            (perTurn !== undefined
              ? ` -- about $${perTurn.toFixed(2)} API-equivalent per turn at this session's measured rate`
              : '') +
            '. Run /compact (or /clear for an unrelated task) before the next message.',
        });
      } else {
        const premium = writePremiumPricer(this.costService)({
          ...last,
          cacheWriteTokens: s.lastContext,
          cacheWrite5mTokens: s.lastContext,
          cacheWrite1hTokens: 0,
        });
        actions.push({
          kind: 'cold-session',
          sessionId: s.sessionId,
          client: s.client,
          ...(title ? { title } : {}),
          contextTokens: s.lastContext,
          ...(premium !== undefined ? { estimatedSaving: premium } : {}),
          basis:
            'cache-write premium on re-writing the whole context instead of reading it ' +
            'back, priced from the same table as cache_health; API-equivalent list price',
          message:
            `Don't resume "${name}" cold: its last turn was ${Math.round(idleMs / 60000)} ` +
            `minutes ago, past the 5-minute prompt-cache TTL, so resuming re-writes all ` +
            `${Math.round(s.lastContext / 1000)}k tokens of context at cache-write prices` +
            (premium !== undefined
              ? ` (about $${premium.toFixed(2)} API-equivalent more than reading it back)`
              : '') +
            '. Start a fresh session, or /compact first.',
        });
      }
    }
    return actions
      .sort((a, b) => (b.estimatedSaving ?? 0) - (a.estimatedSaving ?? 0))
      .slice(0, TOP);
  }
}

function fixesFor(
  report: UsageReport,
  large: SessionAcc[],
  titleOf: (s: SessionAcc) => string | undefined,
): string[] {
  const fixes: string[] = [];
  const carry = report.contextCarry;
  if (carry.share >= MATERIAL_SHARE) {
    const worst = [...large].sort((a, b) => b.peak - a.peak)[0];
    const worstName = worst ? (titleOf(worst) ?? worst.sessionId.slice(0, 8)) : undefined;
    fixes.push(
      `Compact earlier. Every message re-sends the whole conversation, so a long session ` +
        `re-reads its entire history on each step. ${carry.sessionsOverLarge} session(s) grew past ` +
        `${LARGE_CONTEXT_TOKENS / 1000}k tokens of context` +
        (worstName ? ` (largest: "${worstName}", ${Math.round((worst?.peak ?? 0) / 1000)}k)` : '') +
        `. Run /compact once a session passes ~${CARRY_THRESHOLD_TOKENS / 1000}k, and start a ` +
        `fresh session for each new task instead of continuing an old one.`,
    );
  }
  const rebuilds = report.cacheRebuilds;
  if (rebuilds.share >= MATERIAL_SHARE && rebuilds.afterIdle > 0) {
    fixes.push(
      `Don't resume a session that has gone cold. ${rebuilds.afterIdle} time(s) a session was ` +
        `continued after its prompt cache expired, and the whole context was re-written from ` +
        `scratch. After a long break, start a fresh session (or /compact first) rather than ` +
        `picking up where you left off.`,
    );
  }
  const other = rebuilds.count - rebuilds.afterIdle;
  if (rebuilds.share >= MATERIAL_SHARE && other >= 3) {
    fixes.push(
      `Keep the start of a session stable. ${other} cache rebuild(s) happened without an idle ` +
        `gap -- usually a model or speed switch mid-session, or editing CLAUDE.md, tools or MCP ` +
        `servers while a session is running. Make those changes between sessions.`,
    );
  }
  if (fixes.length === 0 && report.verdict !== 'no-data') {
    fixes.push('Nothing significant to fix: little of this period went to carrying old context.');
  }
  return fixes;
}

function caveatsFor(report: UsageReport): string[] {
  const caveats = [
    'Shares are weighted by API-equivalent list price -- a relative measure of how heavy each ' +
      'turn was, not money spent. Anthropic does not publish how subscription limits weight ' +
      'each token type, so treat the shares as a guide to where usage went, not as exact limit ' +
      'consumption.',
    'Waste here is avoidable in part, not whole: some tasks genuinely need a large context.',
  ];
  if (report.weight.unweightedTurns > 0) {
    caveats.push(
      `${report.weight.unweightedTurns} turn(s) have no estimate (a model with no price, or one ` +
        'the client reported its own cost for) and are counted in turns and tokens but not in ' +
        'the shares.',
    );
  }
  return caveats;
}
