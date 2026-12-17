import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../pricing/index.js';

/**
 * One line, once, after a report that actually showed the reader something.
 *
 * Most people meet this package through an MCP registry's one-click install
 * and never see the repository, so the moment a report finds waste is the
 * only moment a star can honestly be asked for. The rules that keep it from
 * becoming nagware:
 *
 * - at most once per machine, ever (a flag file beside the other caches);
 * - only on a real terminal -- never into a pipe, a script, or CI, where
 *   nobody is there to read it and stdout/stderr may be parsed;
 * - on stderr, so stdout stays byte-identical to what the MCP tools return;
 * - `AI_USAGE_NO_STAR_PROMPT=1` disables it, and the flag is still written
 *   first, so turning the variable off later does not resurrect the ask.
 *
 * Nothing is sent anywhere: this is a printed line and a local flag file,
 * like the update-check cache. A flag file that cannot be written means the
 * line is not shown at all -- an ask that would repeat on every run because
 * it could not record itself is worse than no ask.
 */
export const STAR_PROMPT =
  '\nFound where your tokens go? A star helps other developers find this:\n' +
  '  https://github.com/MohitBansal321/ai-usage-mcp\n' +
  'Share your numbers (anonymised): ai-usage report --share\n';

export interface StarPromptOptions {
  /** Injected in tests; defaults to the flag file in the config directory. */
  flagPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Injected in tests; defaults to whether stdout is a terminal. */
  isTTY?: boolean;
  write?: (text: string) => void;
}

export function starPromptFlagPath(): string {
  return join(configDir(), 'star-prompt.json');
}

/** Returns true when the line was shown. */
export function maybeShowStarPrompt(options: StarPromptOptions = {}): boolean {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? process.stdout.isTTY === true;
  if (!isTTY || env.CI) return false;

  const flagPath = options.flagPath ?? starPromptFlagPath();
  if (existsSync(flagPath)) return false;
  try {
    mkdirSync(dirname(flagPath), { recursive: true });
    writeFileSync(flagPath, `${JSON.stringify({ shownAt: new Date().toISOString() }, null, 2)}\n`);
  } catch {
    return false;
  }
  if (env.AI_USAGE_NO_STAR_PROMPT === '1') return false;
  (options.write ?? ((text: string) => process.stderr.write(text)))(STAR_PROMPT);
  return true;
}
