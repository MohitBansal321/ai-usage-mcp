import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Where ai-usage keeps its small local state files (pricing override, caches,
 * once-per-day flags). Kept in its own module with no other imports: the
 * prompt hook reads the morning-brief flag on every prompt and must not drag
 * the pricing tables in with it.
 */
export function configDir(): string {
  if (process.env.AI_USAGE_HOME) return process.env.AI_USAGE_HOME;
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? join(xdg, 'ai-usage-mcp') : join(homedir(), '.config', 'ai-usage-mcp');
}
