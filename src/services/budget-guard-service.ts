import type { BudgetBasis, BudgetPeriod, BudgetReport } from './budget-service.js';

/**
 * The budget guard: warn *before* the expensive prompt, not in a report
 * afterwards (issue #12).
 *
 * A batch CLI cannot do this -- by the time it runs, the money is spent. The
 * two surfaces that can are the MCP tool an agent calls before starting work
 * (`budget_guard`, which asks the person through MCP elicitation when the
 * client supports it) and the status line, which shows the warning while
 * there is still a choice. This module is the shared decision both use: given
 * a budget report, is this `ok`, `warn` or `over`, and what exactly should
 * the warning say?
 *
 * The decision is made on facts first and forecasts second, and says which:
 * `over` means spend already passed the budget; `warn` means the fraction
 * used passed the warning threshold, or a projection crosses the budget
 * before the period ends. A projection is labelled a projection -- the guard
 * never presents arithmetic about the future as a fact about spend.
 */

export type GuardLevel = 'ok' | 'warn' | 'over';

/** Warn from this fraction of the budget used, unless the caller says otherwise. */
export const DEFAULT_GUARD_WARN_AT = 0.8;

export interface GuardDecision {
  level: GuardLevel;
  /** The budget the decision was made against. */
  amount: number;
  basis: BudgetBasis;
  period: BudgetPeriod;
  periodLabel: string;
  spent: number;
  remaining: number;
  fractionUsed: number;
  warnAt: number;
  /** Why the level is what it is, in one sentence a person can act on. */
  reason: string;
  /** The warning to show the person, present unless the level is `ok`. */
  warning?: string;
  /** The full budget report the decision came from, projections and caveats included. */
  budget: BudgetReport;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${(n * 100).toFixed(0)}%`;

export function guardDecision(
  budget: BudgetReport,
  period: BudgetPeriod,
  options: { warnAt?: number } = {},
): GuardDecision {
  const warnAt = options.warnAt ?? DEFAULT_GUARD_WARN_AT;
  const basisLabel = budget.basis === 'estimated' ? 'API-equivalent estimate' : 'reported cost';
  const base = {
    amount: budget.amount,
    basis: budget.basis,
    period,
    periodLabel: budget.period.label,
    spent: budget.spent,
    remaining: budget.remaining,
    fractionUsed: budget.fractionUsed,
    warnAt,
    budget,
  };

  if (budget.overBudget) {
    const reason =
      `${usd(budget.spent)} of the ${usd(budget.amount)} ${budget.period.label} budget ` +
      `(${basisLabel}) is already spent -- ${usd(-budget.remaining)} over.`;
    return {
      ...base,
      level: 'over',
      reason,
      warning: `Budget guard: ${reason} Further work this period spends past the budget.`,
    };
  }

  const projectedOver =
    budget.projections.perCalendarDay.overBy !== undefined ||
    budget.projections.perActiveDay.overBy !== undefined;
  if (budget.fractionUsed >= warnAt || projectedOver) {
    const reason =
      budget.fractionUsed >= warnAt
        ? `${pct(budget.fractionUsed)} of the ${usd(budget.amount)} ${budget.period.label} ` +
          `budget (${basisLabel}) is used: ${usd(budget.spent)} spent, ` +
          `${usd(budget.remaining)} left.`
        : `${usd(budget.spent)} of the ${usd(budget.amount)} ${budget.period.label} budget ` +
          `(${basisLabel}) is spent, and at the current pace the period ends over budget ` +
          `(projection, not spend: ${usd(budget.projections.perCalendarDay.projected)} at ` +
          `calendar-day pace, ${usd(budget.projections.perActiveDay.projected)} at ` +
          'active-day pace).';
    return {
      ...base,
      level: 'warn',
      reason,
      warning: `Budget guard: ${reason}`,
    };
  }

  return {
    ...base,
    level: 'ok',
    reason:
      `${usd(budget.spent)} of the ${usd(budget.amount)} ${budget.period.label} budget ` +
      `(${basisLabel}) used (${pct(budget.fractionUsed)}), ${usd(budget.remaining)} left, ` +
      'and neither pace projection crosses the budget.',
  };
}

/**
 * The guard as configured by environment, for surfaces that cannot take
 * flags -- the status line runs on every message and must stay a glance.
 * `AI_USAGE_BUDGET_AMOUNT` and `AI_USAGE_BUDGET_BASIS` must both be set (the
 * basis has no default anywhere in this package); `AI_USAGE_BUDGET_PERIOD`
 * and `AI_USAGE_BUDGET_WARN_AT` are optional. Anything malformed means no
 * guard, silently: a status line that errors about its own configuration
 * helps nobody, and `ai-usage guard` is where misconfiguration is reported.
 */
export interface GuardConfig {
  amount: number;
  basis: BudgetBasis;
  period: BudgetPeriod;
  warnAt: number;
}

export function guardConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GuardConfig | undefined {
  const amount = Number(env.AI_USAGE_BUDGET_AMOUNT);
  const basis = env.AI_USAGE_BUDGET_BASIS;
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  if (basis !== 'reported' && basis !== 'estimated') return undefined;
  const period = env.AI_USAGE_BUDGET_PERIOD === 'week' ? 'week' : 'month';
  const warnRaw = Number(env.AI_USAGE_BUDGET_WARN_AT);
  const warnAt =
    Number.isFinite(warnRaw) && warnRaw > 0 && warnRaw <= 1 ? warnRaw : DEFAULT_GUARD_WARN_AT;
  return { amount, basis, period, warnAt };
}
