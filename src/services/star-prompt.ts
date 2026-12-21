import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../pricing/index.js';

/**
 * One line, once, after a report that actually showed the reader something.
 *
 * Most people meet this package through an MCP registry's one-click install
 * and never see the repository, so the moment a report finds waste is the
 * only moment a star can honestly be asked for. The same ask now exists on
 * both surfaces -- the CLI (stderr, real terminal only) and the MCP
 * `usage_report` tool (a separate content block, since most traffic arrives
 * through an agent and never sees a terminal) -- and both share this module
 * so the once-per-machine flag, the opt-out and the wording cannot drift.
 *
 * The rules that keep it from becoming nagware:
 *
 * - at most once per machine, ever, across BOTH surfaces (one flag file
 *   beside the other caches);
 * - never in CI, where nobody is there to read it;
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

/** The MCP-surface wording: same ask, addressed to a person reading via their agent. */
export const STAR_PROMPT_MCP =
  'Found where your tokens go? A star helps other developers find ai-usage-mcp: ' +
  'https://github.com/MohitBansal321/ai-usage-mcp -- and `ai-usage report --share` ' +
  'prints an anonymised card of these shares, safe to paste in public. ' +
  'This note appears once per machine; AI_USAGE_NO_STAR_PROMPT=1 turns it off.';

export interface StarPromptOptions {
  /** Injected in tests; defaults to the flag file in the config directory. */
  flagPath?: string;
  env?: NodeJS.ProcessEnv;
}

export function starPromptFlagPath(): string {
  return join(configDir(), 'star-prompt.json');
}

/**
 * Claims the once-per-machine ask: writes the flag and returns true when the
 * caller may show it. The flag is written before the opt-out is honoured, so
 * `AI_USAGE_NO_STAR_PROMPT=1` today does not resurrect the ask tomorrow, and
 * whichever surface claims it first silences the other.
 */
export function claimStarPrompt(options: StarPromptOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (env.CI) return false;

  const flagPath = options.flagPath ?? starPromptFlagPath();
  if (existsSync(flagPath)) return false;
  try {
    mkdirSync(dirname(flagPath), { recursive: true });
    writeFileSync(flagPath, `${JSON.stringify({ shownAt: new Date().toISOString() }, null, 2)}\n`);
  } catch {
    return false;
  }
  return env.AI_USAGE_NO_STAR_PROMPT !== '1';
}
