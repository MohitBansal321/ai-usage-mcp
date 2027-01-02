import {
  ContextService,
  parseTokenCount,
  resolveContextLimits,
} from '../services/context-service.js';
import { formatContextHook, formatMorningBriefHook } from '../services/formatter.js';
import {
  claimMorningBrief,
  releaseMorningBrief,
  type MorningBrief,
} from '../services/habit-service.js';
import { readStdin } from './stdin.js';

/**
 * `ai-usage hook`: Claude Code's UserPromptSubmit hook. Prints a notice when the
 * session's context is at or above the compact limit, and -- on the first
 * prompt of the local day -- the morning brief: yesterday's waste, its biggest
 * cache break, and today's one action. Silent otherwise.
 *
 * It ALWAYS returns 0. For this hook event Claude Code treats exit code 2 as
 * "block the prompt and erase it", so a hook that failed -- on garbage stdin, a
 * missing transcript, or a mistyped flag -- would eat what the user just typed.
 * That is why it reads its two flags itself instead of going through
 * `parseArgs`, which rejects what it does not understand: here an unknown or
 * malformed flag is reported on stderr and otherwise ignored.
 *
 * It runs on every prompt, so it is also the one command that must stay light:
 * `index.ts` dispatches here without loading the rest of the CLI. The context
 * warning opens no database and reads the tail of one file. The morning brief
 * is the one exception, and it is gated by a once-per-day flag file checked
 * first: only the day's first prompt loads the service layer, syncs
 * incrementally and composes the brief; every later prompt pays one small
 * file read. `AI_USAGE_NO_MORNING_BRIEF=1` turns the brief off.
 */
export async function runContextHook(argv: string[]): Promise<number> {
  try {
    const flags: { warn?: number; limit?: number } = {};
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i];
      if (flag !== '--ctx-warn' && flag !== '--ctx-limit') {
        process.stderr.write(`ai-usage hook: ignoring unknown option "${String(flag)}".\n`);
        continue;
      }
      const value = parseTokenCount(argv[++i] ?? '');
      if (value === undefined) {
        process.stderr.write(
          `ai-usage hook: ${flag} expects a token count such as 150k; ignored.\n`,
        );
      } else if (flag === '--ctx-warn') flags.warn = value;
      else flags.limit = value;
    }
    const raw = await readStdin();
    const contextOutput = formatContextHook(
      new ContextService().readHookPayload(raw, resolveContextLimits(flags)),
    );
    const output = (await morningBriefOutput(contextOutput)) ?? contextOutput;
    if (output) process.stdout.write(`${output}\n`);
  } catch (err) {
    process.stderr.write(`ai-usage: hook failed: ${(err as Error).message}\n`);
  }
  return 0;
}

/**
 * The morning brief for the day's first prompt, merged with any context
 * warning, or undefined when today is already claimed (or the brief is off).
 * A composition failure releases the claim so the next prompt retries, and
 * never takes the prompt -- or the context warning -- with it.
 */
async function morningBriefOutput(contextOutput: string | undefined): Promise<string | undefined> {
  if (!claimMorningBrief()) return undefined;
  let service:
    { sync(): Promise<unknown>; morningBrief(): MorningBrief; close(): void } | undefined;
  try {
    const { UsageService } = await import('../services/usage-service.js');
    service = UsageService.open();
    try {
      await service.sync();
    } catch (err) {
      process.stderr.write(
        `ai-usage: sync failed, morning brief from stored data: ${(err as Error).message}\n`,
      );
    }
    const brief = service.morningBrief();
    // Nothing recorded yesterday means nothing to brief on. The day stays
    // claimed, so later prompts do not re-open the database to re-check.
    if (brief.yesterday.totals.records === 0) return undefined;
    return formatMorningBriefHook(brief, contextOutput);
  } catch (err) {
    releaseMorningBrief();
    process.stderr.write(`ai-usage: morning brief failed: ${(err as Error).message}\n`);
    return undefined;
  } finally {
    service?.close();
  }
}
