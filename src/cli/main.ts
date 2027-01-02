import { readFileSync } from 'node:fs';
import { ArgError, parseArgs, type ParsedArgs } from './args.js';
import { FieldError, exceedsThreshold, readField, renderField } from './field.js';
import { HELP_TEXT } from './commands/help.js';
import { VERSION } from '../version.js';
import { resolveContextLimits } from '../services/context-service.js';
import { readStdin } from './stdin.js';
import { UsageService, type UsageQuery } from '../services/usage-service.js';
import { ComparePeriodError } from '../services/period.js';
import type { PageRequest } from '../db/repositories/usage-repository.js';
import { checkForUpdate } from '../services/update-check.js';
import { maybeShowStarPrompt } from './star-prompt.js';
import { runSetup, type SetupClient } from '../services/setup-service.js';
import { receiptEnabled } from '../services/habit-service.js';
import {
  formatBreakdown,
  formatBudget,
  formatClients,
  formatCounterfactual,
  formatDaily,
  formatGlance,
  formatGuard,
  formatImport,
  formatModels,
  formatMorningBrief,
  formatProjects,
  formatReceipt,
  formatReceiptHook,
  formatPlanUsage,
  formatPrune,
  formatSessionDetail,
  formatSetup,
  formatShareCard,
  formatSessions,
  formatStatus,
  formatStatusLine,
  formatSummary,
  formatSyncReport,
  formatVacuum,
  formatUsageReport,
  formatVerify,
} from '../services/formatter.js';

function queryFrom(args: ParsedArgs): UsageQuery {
  const query: UsageQuery = { includeSubagents: args.includeSubagents };
  if (args.today) query.today = true;
  if (args.days !== undefined) query.days = args.days;
  if (args.since !== undefined) query.since = args.since;
  if (args.until !== undefined) query.until = args.until;
  if (args.clients !== undefined) query.clients = args.clients;
  if (args.models !== undefined) query.models = args.models;
  if (args.projects !== undefined) query.projectPaths = args.projects;
  return query;
}

/** The limit/offset/sort a list-shaped command was asked for. */
function pageFrom(args: ParsedArgs): PageRequest {
  const page: PageRequest = {};
  if (args.limit !== undefined) page.limit = args.limit;
  if (args.offset !== undefined) page.offset = args.offset;
  if (args.sort !== undefined) page.sort = args.sort;
  return page;
}

/**
 * Renders a command's result, and reports whether a threshold was breached.
 *
 * `--field` prints ONE value and nothing else, so a shell can consume it without
 * `jq`. `--fail-over` turns the same value into an exit code, which is the other
 * half of being usable from a scheduled job: a report nobody reads cannot page
 * anyone.
 *
 * @returns true when `--fail-over` was given and the threshold was exceeded.
 */
function emit(args: ParsedArgs, text: string, data: unknown): boolean {
  if (args.field !== undefined) {
    const value = readField(data, args.field);
    process.stdout.write(`${renderField(value, args.field)}\n`);
    if (args.failOver === undefined) return false;
    if (!exceedsThreshold(value, args.failOver, args.field)) return false;
    process.stderr.write(
      `ai-usage: ${args.field} is ${String(value)}, over the --fail-over threshold ` +
        `of ${args.failOver}.\n`,
    );
    return true;
  }
  process.stdout.write(args.json ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
  return false;
}

/** Exit 1 on a breached threshold, 0 otherwise -- the value a script branches on. */
const THRESHOLD_EXIT = 1;

/**
 * Commands that only read the local database. On a database no sync has ever
 * filled -- the first `npx -p ai-usage-mcp ai-usage report` anyone runs -- these
 * answered "0 turns" about a machine full of usage, so they sync first. Later
 * runs used to read whatever was stored, however old: a database last synced
 * three weeks earlier printed a 7-day report of "0 turns". Now they sync
 * incrementally whenever the stored data is older than the freshness window,
 * the same rule the MCP server and the status line follow.
 */
const READS_STORED_USAGE = new Set([
  'stats',
  'models',
  'clients',
  'projects',
  'sessions',
  'session',
  'budget',
  'export',
  'breakdown',
  'limits',
  'report',
  'daily',
  'counterfactual',
  'glance',
  'guard',
  'receipt',
  'brief',
]);

/** Same knob and default as the MCP server's freshness gate. */
const FRESHNESS_MS = Number(process.env.AI_USAGE_FRESHNESS_MS ?? 30_000);

export async function run(argv: string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgError) {
      process.stderr.write(`${err.message}\nRun \`ai-usage help\` for usage.\n`);
      return 2;
    }
    throw err;
  }

  if (args.command === 'version' || args.command === '--version') {
    process.stdout.write(`ai-usage-mcp ${VERSION}\n`);
    return 0;
  }

  if (args.help || args.command === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (args.command === 'setup') {
    const clients = args.clients?.filter(
      (c): c is SetupClient => c === 'claude-code' || c === 'codex',
    );
    if (args.clients && clients && clients.length !== args.clients.length) {
      process.stderr.write(
        'setup configures claude-code and codex; --client opencode has no config ' +
          'setup writes (see docs/INSTALL.md for OpenCode).\n',
      );
      return 2;
    }
    const report = runSetup({
      ...(clients && clients.length > 0 ? { clients } : {}),
      dryRun: args.dryRun,
      undo: args.undo,
    });
    const breached = emit(args, formatSetup(report), report);
    if (breached) return THRESHOLD_EXIT;
    return report.failed ? 1 : 0;
  }

  if (args.command === 'receipt' && args.hook) {
    // Claude Code's SessionEnd hook. It must never fail the session ending:
    // every error is a stderr line and exit 0, and the opt-out is silence.
    if (!receiptEnabled()) return 0;
    let hookService: UsageService | undefined;
    try {
      await readStdin(); // the SessionEnd payload; nothing in it changes the receipt
      hookService = UsageService.open();
      try {
        // The session that just ended wrote its last turns after the last
        // sync, so freshness is not enough here.
        await hookService.sync();
      } catch (err) {
        process.stderr.write(
          `ai-usage: sync failed, receipt from stored data: ${(err as Error).message}\n`,
        );
      }
      const receipt = hookService.sessionReceipt();
      // A session that recorded no turns today has nothing to receipt.
      if (receipt.today.records > 0) process.stdout.write(`${formatReceiptHook(receipt)}\n`);
    } catch (err) {
      process.stderr.write(`ai-usage: receipt hook failed: ${(err as Error).message}\n`);
    } finally {
      hookService?.close();
    }
    return 0;
  }

  const service = UsageService.open();
  try {
    if (READS_STORED_USAGE.has(args.command) && !service.hasSynced()) {
      // stderr, so stdout stays exactly what the same command prints on any
      // later run, and what the MCP tools return.
      process.stderr.write(
        "ai-usage: first run -- reading your coding agents' history into the " +
          'local database.\nLater commands only read what changed since.\n',
      );
      await service.sync();
    } else if (READS_STORED_USAGE.has(args.command)) {
      try {
        await service.syncIfStale(FRESHNESS_MS);
      } catch (err) {
        // Like the MCP server: a failed refresh answers from what is stored,
        // and says so, rather than failing the read.
        process.stderr.write(
          `ai-usage: sync failed, showing stored data: ${(err as Error).message}\n`,
        );
      }
    }
    switch (args.command) {
      case 'status': {
        // The registry check runs alongside the local status work rather than
        // after it, so a slow network never adds to the command's wall time.
        const [status, update] = await Promise.all([
          service.status(),
          checkForUpdate({ current: VERSION }),
        ]);
        return emit(args, formatStatus(status, update), {
          version: VERSION,
          ...status,
          ...(update ? { updateAvailable: update } : {}),
        })
          ? THRESHOLD_EXIT
          : 0;
      }

      case 'sync': {
        // The price list downloads alongside the sync rather than before it, so
        // a slow network never adds to the command's wall time more than once a
        // day. Whichever finishes last prices the stored rows the other missed.
        const [report, pricingRefresh] = await Promise.all([
          service.sync({
            ...(args.since ? { since: new Date(args.since) } : {}),
            ...(args.until ? { until: new Date(args.until) } : {}),
            ...(args.allStores ? { allStores: true } : {}),
            ...(args.full ? { full: true } : {}),
            ...(args.clients ? { clients: args.clients } : {}),
          }),
          service.refreshPricing(),
        ]);
        emit(args, formatSyncReport(report, pricingRefresh), { ...report, pricingRefresh });
        return report.results.some((r) => !r.available && r.reason?.startsWith('Collection failed'))
          ? 1
          : 0;
      }

      case 'stats': {
        const report = service.summary(queryFrom(args), { compare: args.compare });
        return emit(args, formatSummary(report, service.costService), report) ? THRESHOLD_EXIT : 0;
      }

      case 'models': {
        const report = service.modelUsage(queryFrom(args), pageFrom(args));
        return emit(args, formatModels(report, service.costService), report) ? THRESHOLD_EXIT : 0;
      }

      case 'clients': {
        const report = service.clientUsage(queryFrom(args), pageFrom(args));
        return emit(args, formatClients(report, service.costService), report) ? THRESHOLD_EXIT : 0;
      }

      case 'projects': {
        const report = service.projectUsage(queryFrom(args), pageFrom(args));
        return emit(args, formatProjects(report, service.costService), report) ? THRESHOLD_EXIT : 0;
      }

      case 'sessions': {
        const page = service.recentSessions(queryFrom(args), pageFrom(args));
        return emit(args, formatSessions(page, service.costService), page) ? THRESHOLD_EXIT : 0;
      }

      case 'session': {
        const id = args.positionals[0];
        if (!id) {
          process.stderr.write('Usage: ai-usage session <session-id>\n');
          return 2;
        }
        const result = service.sessionUsage(id, args.includeSubagents);
        if (!result) {
          process.stderr.write(
            `No session matching "${id}". Try \`ai-usage sessions\` to list known sessions.\n`,
          );
          return 1;
        }
        if ('ambiguous' in result) {
          process.stderr.write(
            `"${id}" matches ${result.ambiguous.length} sessions:\n${result.ambiguous.map((s) => `  ${s}`).join('\n')}\n`,
          );
          return 1;
        }
        return emit(args, formatSessionDetail(result, service.costService), result)
          ? THRESHOLD_EXIT
          : 0;
      }

      case 'prune': {
        if (!args.before) {
          process.stderr.write(
            'Usage: ai-usage prune --before <ISO date> [--yes]\n' +
              'Without --yes this is a dry run: it reports what would be removed and\n' +
              'deletes nothing. --before is exclusive, so --before 2026-01-01 removes\n' +
              "2025 and keeps New Year's Day.\n",
          );
          return 2;
        }
        const result = service.prune(args.before, {
          apply: args.yes,
          query: queryFrom(args),
        });
        return emit(args, formatPrune(result), result) ? THRESHOLD_EXIT : 0;
      }

      case 'vacuum': {
        const result = service.vacuum();
        return emit(args, formatVacuum(result), result) ? THRESHOLD_EXIT : 0;
      }

      case 'import': {
        const path = args.positionals[0];
        if (!path) {
          process.stderr.write(
            'Usage: ai-usage import <file.jsonl>\n' +
              'Reads JSON Lines as written by `ai-usage export --format jsonl`, from this\n' +
              'machine or another one. Merging is idempotent: record ids are derived from\n' +
              'source identifiers, so the same turn cannot be counted twice.\n',
          );
          return 2;
        }
        let contents: string;
        try {
          contents = readFileSync(path, 'utf8');
        } catch (err) {
          process.stderr.write(`Cannot read ${path}: ${(err as Error).message}\n`);
          return 2;
        }
        const result = service.importRecords(contents.split(/\r?\n/));
        const breached = emit(args, formatImport(result), result);
        if (breached) return THRESHOLD_EXIT;
        // A partially rejected import is a failure worth a non-zero exit: a
        // merge that silently dropped rows would under-count for ever after.
        return result.rejected.length > 0 ? 1 : 0;
      }

      case 'budget': {
        if (args.amount === undefined) {
          process.stderr.write(
            'Usage: ai-usage budget --amount <n> --basis reported|estimated [--period month|week]\n',
          );
          return 2;
        }
        if (args.basis === undefined) {
          // No default, for the same reason --fail-over has none: reported and
          // estimated cost are separate figures that are never summed, so a
          // budget with no stated basis is a budget against nothing in
          // particular -- and the right answer differs for a subscriber.
          process.stderr.write(
            'budget requires --basis reported|estimated.\n' +
              '  reported  = what a client actually charged. Claude Code and Codex report no\n' +
              '              cost, so their usage is NOT counted on this basis.\n' +
              '  estimated = API-equivalent list price. On a Pro/Max subscription your marginal\n' +
              '              cost per request is $0, so this is a shadow price, not a bill.\n' +
              'There is no default: the two are never summed, so one must be chosen.\n',
          );
          return 2;
        }
        const report = service.budget({
          amount: args.amount,
          basis: args.basis,
          period: args.budgetPeriod ?? 'month',
          query: queryFrom(args),
        });
        const breached = emit(args, formatBudget(report), report);
        // Exit 1 on a fact (spend already over), never on a forecast: a
        // projection is a claim about the future, and failing a nightly job on
        // one would page somebody about arithmetic rather than about spend.
        // `--fail-over` remains available for thresholding a projection on purpose.
        if (breached) return THRESHOLD_EXIT;
        return report.overBudget ? THRESHOLD_EXIT : 0;
      }

      case 'export': {
        // Streamed, not buffered: a record-level export of a busy database is
        // hundreds of thousands of rows, and building one string would hold the
        // whole export in memory only to hand it to a pipe a line at a time.
        const { filter } = service.exportFilter(queryFrom(args));
        const result = service.exportRecords(filter, (line) => process.stdout.write(`${line}\n`), {
          ...(args.format ? { format: args.format } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        if (result.rows < result.total) {
          process.stderr.write(
            `ai-usage: exported ${result.rows} of ${result.total} matching record(s) ` +
              `(--limit ${args.limit}). Drop --limit to export them all.\n`,
          );
        }
        return 0;
      }

      case 'breakdown': {
        if (!args.by?.length) {
          process.stderr.write(
            'Usage: ai-usage breakdown --by <axis>[,<axis>]\n' +
              'Example: ai-usage breakdown --by project,day --days 30\n',
          );
          return 2;
        }
        const report = service.breakdown(args.by, queryFrom(args), pageFrom(args));
        return emit(args, formatBreakdown(report), report) ? THRESHOLD_EXIT : 0;
      }

      case 'statusline': {
        // Each step that can fail on its own is allowed to, without taking the
        // line with it: a status line that throws shows nothing at all, which is
        // worse than one that shows what it still can.
        const raw = await readStdin();
        let sessionId: string | undefined;
        let transcriptPath: string | undefined;
        try {
          ({ sessionId, transcriptPath } = service.recordStatusLine(raw));
        } catch (err) {
          process.stderr.write(
            `ai-usage: could not store the plan-limit reading: ${(err as Error).message}\n`,
          );
        }
        try {
          await service.syncIfStale(FRESHNESS_MS);
        } catch (err) {
          process.stderr.write(`ai-usage: sync failed: ${(err as Error).message}\n`);
        }
        const report = service.statusLine(sessionId, new Date(), {
          transcriptPath,
          limits: resolveContextLimits({ warn: args.ctxWarn, limit: args.ctxLimit }),
        });
        const color = !args.noColor && !process.env.NO_COLOR;
        return emit(args, formatStatusLine(report, { color }), report) ? THRESHOLD_EXIT : 0;
      }

      case 'limits': {
        const report = service.planUsage({ includeSubagents: args.includeSubagents });
        return emit(args, formatPlanUsage(report, service.costService), report)
          ? THRESHOLD_EXIT
          : 0;
      }

      case 'report': {
        const report = service.usageReport(queryFrom(args));
        const breached = emit(
          args,
          args.share ? formatShareCard(report) : formatUsageReport(report),
          report,
        );
        // After the report, on stderr, once per machine, terminal only: the
        // moment the report showed something is the honest moment to ask.
        // Never after --share (the card already carries the link), --json or
        // --field (a script is reading), or a no-data report (nothing was
        // shown, so nothing is owed).
        if (!args.share && !args.json && args.field === undefined && report.verdict !== 'no-data')
          maybeShowStarPrompt();
        return breached ? THRESHOLD_EXIT : 0;
      }

      case 'daily': {
        const report = service.dailyUsage(queryFrom(args), args.grain);
        return emit(args, formatDaily(report), report) ? THRESHOLD_EXIT : 0;
      }

      case 'counterfactual': {
        const report = service.counterfactualCost(queryFrom(args), args.counterfactualModels);
        return emit(args, formatCounterfactual(report, service.costService), report)
          ? THRESHOLD_EXIT
          : 0;
      }

      case 'glance': {
        const glance = service.dailyGlance();
        return emit(args, formatGlance(glance), glance) ? THRESHOLD_EXIT : 0;
      }

      case 'receipt': {
        const receipt = service.sessionReceipt();
        return emit(args, formatReceipt(receipt), receipt) ? THRESHOLD_EXIT : 0;
      }

      case 'brief': {
        const brief = service.morningBrief();
        return emit(args, formatMorningBrief(brief), brief) ? THRESHOLD_EXIT : 0;
      }

      case 'guard': {
        if (args.amount === undefined || args.basis === undefined) {
          process.stderr.write(
            'Usage: ai-usage guard --amount <n> --basis reported|estimated ' +
              '[--period month|week] [--warn-at 0.8]\n' +
              'Exits 1 when the budget is already over, 0 otherwise (warn included): ' +
              'a script can gate expensive work on it. --basis has no default -- ' +
              'reported and estimated cost are never summed.\n',
          );
          return 2;
        }
        const decision = service.budgetGuard({
          amount: args.amount,
          basis: args.basis,
          period: args.budgetPeriod ?? 'month',
          ...(args.warnAt !== undefined ? { warnAt: args.warnAt } : {}),
          query: queryFrom(args),
        });
        const breached = emit(args, formatGuard(decision), decision);
        if (breached) return THRESHOLD_EXIT;
        return decision.level === 'over' ? THRESHOLD_EXIT : 0;
      }

      case 'verify': {
        // Sync first, then compare only what existed at that moment: the clients
        // keep writing while we read, and a cutoff is the only way the diff can
        // be exactly zero rather than "a couple of requests behind".
        await service.sync({ ...(args.allStores ? { allStores: true } : {}) });
        const cutoff = new Date();
        const report = await service.verify({
          cutoff,
          ...(args.allStores ? { allStores: true } : {}),
        });
        emit(args, formatVerify(report), report);
        return report.allMatch ? 0 : 1;
      }

      default: {
        process.stderr.write(`Unknown command "${args.command}".\n\n${HELP_TEXT}`);
        return 2;
      }
    }
  } catch (err) {
    // A bad --field is a usage error, like any other bad flag: one clean line
    // and exit 2, not a stack trace. Getting this wrong matters more here than
    // elsewhere, because the caller is a script reading the exit code.
    // A bad --field and an impossible --compare are both the caller getting the
    // flags wrong, so both exit the same way a rejected flag does.
    if (err instanceof FieldError || err instanceof ComparePeriodError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  } finally {
    service.close();
  }
}

/**
 * The exit code is *set*, never forced with `process.exit()`.
 *
 * A hard exit tears the process down while libuv handles are still closing. On
 * Windows that is not merely untidy: once the update check has opened a TLS
 * connection to the registry, `process.exit()` trips an assertion inside libuv
 * itself --
 *
 *   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c
 *
 * -- which aborts the process with code 127 *after* the report has already been
 * printed in full. The output is correct and the exit status says catastrophic
 * failure, so anything scripting this command sees a hard failure roughly once a
 * day: the registry answer is cached for 24h, so it is the first run after that
 * cache expires that pays. `AI_USAGE_NO_UPDATE_CHECK=1` avoided it only by
 * skipping the fetch entirely.
 *
 * Setting `exitCode` and letting the loop drain is both correct and measurably
 * faster here, because nothing is left half-closed on the way out.
 *
 * Exported rather than run on import, so the MCP server can hand a person who
 * launched it from a terminal the same report this CLI prints.
 */
export function runAndSetExitCode(argv: string[]): Promise<void> {
  return run(argv)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`ai-usage: ${(err as Error).stack ?? String(err)}\n`);
      process.exitCode = 1;
    });
}
