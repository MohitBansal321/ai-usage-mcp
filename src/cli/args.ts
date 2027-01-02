import { CLIENT_IDS, isClientId, type ClientId } from '../models/usage-record.js';
import { parseTokenCount } from '../services/context-service.js';
import { EXPORT_FORMATS, type ExportFormat } from '../services/export-service.js';
import {
  BUDGET_BASES,
  BUDGET_PERIODS,
  type BudgetBasis,
  type BudgetPeriod,
} from '../services/budget-service.js';
import {
  GROUP_AXES,
  MAX_GROUP_AXES,
  SORT_KEYS,
  TIME_GRAINS,
  type GroupAxis,
  type SortKey,
  type TimeGrain,
} from '../db/repositories/usage-repository.js';

export interface ParsedArgs {
  command: string;
  positionals: string[];
  today: boolean;
  days?: number;
  since?: string;
  until?: string;
  /** Scope filters. Repeatable, or comma-separated; each matches ANY value given. */
  clients?: ClientName[];
  models?: string[];
  projects?: string[];
  limit?: number;
  offset?: number;
  sort?: SortKey;
  grain?: TimeGrain;
  by?: GroupAxis[];
  field?: string;
  failOver?: number;
  format?: ExportFormat;
  amount?: number;
  basis?: BudgetBasis;
  budgetPeriod?: BudgetPeriod;
  before?: string;
  yes: boolean;
  compare: boolean;
  /** Target models for `counterfactual`. Repeatable, or comma-separated. */
  counterfactualModels?: string[];
  includeSubagents: boolean;
  allStores: boolean;
  full: boolean;
  json: boolean;
  /** report only: print the anonymised, paste-in-public share card instead. */
  share: boolean;
  /** statusline only: no ANSI colour. `NO_COLOR` in the environment does the same. */
  noColor: boolean;
  /** statusline and hook: context size, in tokens, from which the size turns yellow. */
  ctxWarn?: number;
  /** statusline and hook: context size, in tokens, from which compacting is advised. */
  ctxLimit?: number;
  /** setup only: print what would change, write nothing. */
  dryRun: boolean;
  /** setup only: remove the entries setup adds. */
  undo: boolean;
  /** guard only: warn from this fraction of the budget used (0-1). */
  warnAt?: number;
  /** receipt only: Claude Code SessionEnd hook form -- JSON out, always exit 0. */
  hook: boolean;
  help: boolean;
}

type ClientName = ClientId;

export class ArgError extends Error {}

/**
 * Splits a repeatable, comma-separated flag.
 *
 * `--model a,b` used to be one literal id that matched nothing and reported an
 * empty period at exit 0 -- a typo rendered as a fact about the data. The plural
 * form already existed on `counterfactual --models`, which made the silent empty
 * result more surprising, not less.
 */
function toList(flag: string, raw: string): string[] {
  const values = raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.length === 0) throw new ArgError(`${flag} requires at least one non-empty value.`);
  return values;
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined) throw new ArgError(`${flag} requires a value.`);
  return value;
}

/**
 * Rejects a filter that would silently stop filtering.
 *
 * An empty `--model ""` is falsy, so it used to be dropped on the way to the
 * query and the command answered with the *unfiltered* totals -- the whole
 * database, presented as though the filter had applied. That is the one failure
 * mode this project cannot have: a wrong number that looks like a right one.
 * `--models ""` already refused; these now agree with it.
 */
function requireNonEmpty(flag: string, value: string | undefined): string {
  const v = requireValue(flag, value);
  if (v.trim() === '') throw new ArgError(`${flag} requires a non-empty value.`);
  return v;
}

/**
 * `--sort cost` is refused on purpose.
 *
 * Reported and estimated cost are separate figures that must never be summed, so
 * "order by cost" has no single answer: ordering by one sorts every row priced
 * on the other basis as though it were $0. Guessing which the user meant is
 * exactly the wrong-number-that-looks-right this project exists to avoid.
 */
function toSortKey(raw: string): SortKey {
  if (SORT_KEYS.includes(raw as SortKey)) return raw as SortKey;
  if (raw === 'cost') {
    throw new ArgError(
      '--sort cost is ambiguous: reported and estimated cost are separate figures and are ' +
        'never summed, so ordering by one would sort every row priced on the other basis as ' +
        '$0. Use --sort reported-cost or --sort estimated-cost.',
    );
  }
  throw new ArgError(`--sort expects one of ${SORT_KEYS.join(', ')}, got "${raw}".`);
}

function toNumber(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ArgError(`${flag} expects a number, got "${raw}".`);
  return n;
}

function toNonNegativeInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0)
    throw new ArgError(`${flag} expects a non-negative integer, got "${raw}".`);
  return n;
}

function toPositiveInt(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new ArgError(`${flag} expects a positive integer, got "${raw}".`);
  return n;
}

/** `150k`, `1.5m` or `150000`, as a token count. */
function toTokenCount(flag: string, raw: string): number {
  const n = parseTokenCount(raw);
  if (n === undefined)
    throw new ArgError(`${flag} expects a token count such as 150k, 1.5m or 150000, got "${raw}".`);
  return n;
}

/**
 * Rejects a date the parser cannot read, rather than carrying it inwards.
 *
 * `new Date('nonsense')` is not an error, it is an Invalid Date -- and it stays
 * quiet until something calls `.toISOString()` on it, which is where the period
 * is resolved, several layers in. That surfaced a raw `RangeError: Invalid time
 * value` stack trace and exit 1, where every other bad flag here gives one clean
 * line and exit 2. The value is checked at the boundary it enters through.
 */
function toTimestamp(flag: string, raw: string): string {
  if (Number.isNaN(new Date(raw).getTime()))
    throw new ArgError(
      `${flag} expects an ISO 8601 date or date-time, got "${raw}". Example: ${flag} 2026-09-01.`,
    );
  return raw;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    command: 'help',
    positionals: [],
    today: false,
    includeSubagents: true,
    allStores: false,
    full: false,
    json: false,
    share: false,
    noColor: false,
    dryRun: false,
    undo: false,
    help: false,
    compare: false,
    yes: false,
    hook: false,
  };

  const rest = [...argv];
  const first = rest[0];
  if (first && !first.startsWith('-')) {
    args.command = first;
    rest.shift();
  }

  while (rest.length > 0) {
    const token = rest.shift() as string;
    switch (token) {
      case '--today':
        args.today = true;
        break;
      case '--days':
        args.days = toPositiveInt('--days', requireValue('--days', rest.shift()));
        break;
      case '--since':
        args.since = toTimestamp('--since', requireValue('--since', rest.shift()));
        break;
      case '--until':
        args.until = toTimestamp('--until', requireValue('--until', rest.shift()));
        break;
      case '--client': {
        const values = toList('--client', requireNonEmpty('--client', rest.shift()));
        const clients: ClientName[] = values.map((value) => {
          if (!isClientId(value)) {
            throw new ArgError(
              `--client expects one of ${CLIENT_IDS.map((c) => `"${c}"`).join(', ')}, got "${value}".`,
            );
          }
          return value;
        });
        args.clients = [...(args.clients ?? []), ...clients];
        break;
      }
      case '--model':
        args.models = [
          ...(args.models ?? []),
          ...toList('--model', requireNonEmpty('--model', rest.shift())),
        ];
        break;
      case '--project':
        args.projects = [
          ...(args.projects ?? []),
          ...toList('--project', requireNonEmpty('--project', rest.shift())),
        ];
        break;
      // `--models` is kept as an alias: it predates `--target-models` and is in
      // the README. The two names exist because `--model` (scope) and `--models`
      // (targets) differ by one letter and mean entirely different things.
      case '--models':
      case '--target-models':
        args.counterfactualModels = [
          ...(args.counterfactualModels ?? []),
          ...toList(token, requireValue(token, rest.shift())),
        ];
        break;

      case '--limit':
        args.limit = toPositiveInt('--limit', requireValue('--limit', rest.shift()));
        break;
      case '--offset':
        args.offset = toNonNegativeInt('--offset', requireValue('--offset', rest.shift()));
        break;
      case '--sort':
        args.sort = toSortKey(requireValue('--sort', rest.shift()));
        break;
      case '--by': {
        const axes = toList('--by', requireNonEmpty('--by', rest.shift()));
        for (const axis of axes) {
          if (!GROUP_AXES.includes(axis as GroupAxis))
            throw new ArgError(`--by expects axes from ${GROUP_AXES.join(', ')}, got "${axis}".`);
        }
        if (new Set(axes).size !== axes.length)
          throw new ArgError(`--by axes must be distinct, got "${axes.join(',')}".`);
        if (axes.length > MAX_GROUP_AXES)
          throw new ArgError(
            `--by accepts at most ${MAX_GROUP_AXES} axes, got ${axes.length}. ` +
              `Crossing more than that is a question for the underlying records.`,
          );
        args.by = [...(args.by ?? []), ...(axes as GroupAxis[])];
        break;
      }
      case '--before':
        args.before = toTimestamp('--before', requireValue('--before', rest.shift()));
        break;
      case '--yes':
        args.yes = true;
        break;
      case '--amount':
        args.amount = toNumber('--amount', requireValue('--amount', rest.shift()));
        if (args.amount <= 0) throw new ArgError('--amount must be greater than 0.');
        break;
      case '--basis': {
        const value = requireValue('--basis', rest.shift());
        if (!BUDGET_BASES.includes(value as BudgetBasis))
          throw new ArgError(`--basis expects ${BUDGET_BASES.join(' or ')}, got "${value}".`);
        args.basis = value as BudgetBasis;
        break;
      }
      case '--period': {
        const value = requireValue('--period', rest.shift());
        if (!BUDGET_PERIODS.includes(value as BudgetPeriod))
          throw new ArgError(
            `--period expects ${BUDGET_PERIODS.join(' or ')}, got "${value}". ` +
              `A budget needs a period with an END to project towards, which a rolling ` +
              `window does not have.`,
          );
        args.budgetPeriod = value as BudgetPeriod;
        break;
      }
      case '--field':
        args.field = requireNonEmpty('--field', rest.shift());
        break;
      case '--fail-over':
        args.failOver = toNumber('--fail-over', requireValue('--fail-over', rest.shift()));
        break;
      case '--format': {
        const value = requireValue('--format', rest.shift());
        if (!EXPORT_FORMATS.includes(value as ExportFormat))
          throw new ArgError(
            `--format expects one of ${EXPORT_FORMATS.join(', ')}, got "${value}".`,
          );
        args.format = value as ExportFormat;
        break;
      }
      case '--csv':
        args.format = 'csv';
        break;
      case '--grain': {
        const value = requireValue('--grain', rest.shift());
        if (!TIME_GRAINS.includes(value as TimeGrain))
          throw new ArgError(`--grain expects one of ${TIME_GRAINS.join(', ')}, got "${value}".`);
        args.grain = value as TimeGrain;
        break;
      }
      case '--compare': {
        const value = requireValue('--compare', rest.shift());
        // Only `previous` for now, but it takes a value rather than being a bare
        // flag so `--compare 2026-08-01..2026-08-07` can be added without
        // changing the shape of what already works.
        if (value !== 'previous')
          throw new ArgError(`--compare expects "previous", got "${value}".`);
        args.compare = true;
        break;
      }
      case '--no-subagents':
        args.includeSubagents = false;
        break;
      case '--all-stores':
        args.allStores = true;
        break;
      case '--full':
        args.full = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--share':
        args.share = true;
        break;
      case '--no-color':
        args.noColor = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--undo':
        args.undo = true;
        break;
      case '--hook':
        args.hook = true;
        break;
      case '--warn-at': {
        const value = toNumber('--warn-at', requireValue('--warn-at', rest.shift()));
        if (value <= 0 || value > 1)
          throw new ArgError(`--warn-at expects a fraction between 0 and 1, got ${value}.`);
        args.warnAt = value;
        break;
      }
      case '--ctx-warn':
        args.ctxWarn = toTokenCount('--ctx-warn', requireValue('--ctx-warn', rest.shift()));
        break;
      case '--ctx-limit':
        args.ctxLimit = toTokenCount('--ctx-limit', requireValue('--ctx-limit', rest.shift()));
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '-v':
      case '--version':
        args.command = 'version';
        break;
      default:
        if (token.startsWith('-')) throw new ArgError(`Unknown option "${token}".`);
        args.positionals.push(token);
    }
  }

  // A threshold with nothing to threshold cannot be checked, and silently not
  // checking is the worst failure an alert can have: it looks like everything is
  // fine forever. There is deliberately no default field -- reported and
  // estimated cost are never summed, so "fail if cost exceeds $25" has no single
  // answer and guessing one would ignore every record priced the other way.
  if (args.failOver !== undefined && args.field === undefined)
    throw new ArgError(
      '--fail-over requires --field, naming the value to threshold. ' +
        'There is no default: reported and estimated cost are separate figures that are never ' +
        'summed, so a default would silently ignore every record priced the other way. ' +
        'Example: ai-usage stats --today --field overall.cost.estimated --fail-over 25',
    );

  // A flag that silently does nothing on the wrong command is how a user
  // pastes a full report -- session titles and all -- believing it was the
  // anonymised card. Refuse instead, and say which command it belongs to.
  if (args.share && args.command !== 'report')
    throw new ArgError(
      `--share belongs to the report command, not "${args.command}". ` +
        'Example: ai-usage report --share',
    );
  if (args.share && args.json)
    throw new ArgError(
      '--share and --json contradict each other: the share card is anonymised text ' +
        'for pasting in public, --json is the full report including session titles. ' +
        'Pick one.',
    );
  if (args.share && args.field !== undefined)
    throw new ArgError('--share and --field contradict each other. Pick one.');
  if ((args.dryRun || args.undo) && args.command !== 'setup')
    throw new ArgError(
      `--dry-run and --undo belong to the setup command, not "${args.command}". ` +
        'Example: ai-usage setup --dry-run',
    );
  if (args.hook && args.command !== 'receipt')
    throw new ArgError(
      `--hook belongs to the receipt command, not "${args.command}". ` +
        'Example: ai-usage receipt --hook',
    );
  if (args.warnAt !== undefined && args.command !== 'guard')
    throw new ArgError(
      `--warn-at belongs to the guard command, not "${args.command}". ` +
        'Example: ai-usage guard --amount 500 --basis estimated --warn-at 0.8',
    );

  // Both given, so a contradiction is the caller's to fix. (One given against a
  // default or the environment is reconciled quietly by `resolveContextLimits`.)
  if (args.ctxWarn !== undefined && args.ctxLimit !== undefined && args.ctxWarn > args.ctxLimit)
    throw new ArgError(
      `--ctx-warn must not exceed --ctx-limit, got ${args.ctxWarn} and ${args.ctxLimit}.`,
    );

  // Checked here rather than per-flag, because the ordering is only knowable
  // once both bounds have been seen, whichever order they were typed in.
  if (args.since && args.until && new Date(args.since) >= new Date(args.until))
    throw new ArgError(
      `--since must be before --until, got --since "${args.since}" and --until "${args.until}".`,
    );

  return args;
}
