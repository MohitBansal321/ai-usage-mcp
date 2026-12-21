import { claimStarPrompt, STAR_PROMPT, type StarPromptOptions } from '../services/star-prompt.js';

export { STAR_PROMPT, starPromptFlagPath } from '../services/star-prompt.js';
export type { StarPromptOptions } from '../services/star-prompt.js';

export interface CliStarPromptOptions extends StarPromptOptions {
  /** Injected in tests; defaults to whether stdout is a terminal. */
  isTTY?: boolean;
  write?: (text: string) => void;
}

/**
 * The terminal form of the ask: only on a real terminal -- never into a pipe,
 * a script, or CI, where nobody is there to read it and stdout/stderr may be
 * parsed -- and on stderr, so stdout stays byte-identical to what the MCP
 * tools return. The once-per-machine flag and the opt-out live in
 * `services/star-prompt.ts`, shared with the MCP surface so the ask fires at
 * most once across both. Returns true when the line was shown.
 */
export function maybeShowStarPrompt(options: CliStarPromptOptions = {}): boolean {
  const isTTY = options.isTTY ?? process.stdout.isTTY === true;
  if (!isTTY) return false;
  if (!claimStarPrompt(options)) return false;
  (options.write ?? ((text: string) => process.stderr.write(text)))(STAR_PROMPT);
  return true;
}
