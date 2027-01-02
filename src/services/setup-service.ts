import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

/**
 * `ai-usage setup`: wire the MCP server, the status line and the prompt hook
 * into Claude Code and Codex in one command, instead of three hand-edited
 * config files.
 *
 * These are other programs' config files, edited by hand, full of things this
 * package knows nothing about. So the rules are the conservative ones:
 *
 * - **Merge, never replace.** Existing keys, servers, hooks and TOML tables
 *   are kept exactly as they are. Only the entries named below are added.
 * - **Never clobber a different choice.** A status line or an `ai-usage` MCP
 *   entry that already points somewhere else is left alone and reported as a
 *   conflict -- setup does not win arguments with the user's own config.
 * - **Back up before writing.** Every existing file that changes is copied to
 *   `<file>.ai-usage-backup-<timestamp>` first, and the path is printed.
 * - **Malformed means stop.** A config that does not parse is reported and
 *   left byte-identical; setup never "fixes" a file it cannot read.
 * - **Idempotent.** Running setup twice changes nothing the second time.
 * - **`--dry-run`** prints exactly what would change and writes nothing, not
 *   even a backup. **`--undo`** removes only the entries setup adds (matched
 *   by content, so an entry the user has since pointed elsewhere survives).
 *
 * What gets written:
 *
 * - Claude Code: `mcpServers.ai-usage` in `~/.claude.json` (user scope, the
 *   file `claude mcp add -s user` writes), plus `statusLine`, the
 *   `UserPromptSubmit` hook (context warning + morning brief) and the
 *   `SessionEnd` receipt hook in `~/.claude/settings.json`.
 * - Codex: the `[mcp_servers.ai-usage]` table in `~/.codex/config.toml`
 *   (`$CODEX_HOME` honoured), appended as text -- the rest of the TOML is
 *   never re-serialised, so comments and formatting survive.
 *
 * The MCP entry runs `npx -y ai-usage-mcp`, so it works with nothing
 * installed and re-resolves on each cold start. The status line and hook run
 * on every message/prompt, where npx adds about half a second, so they use a
 * globally installed `ai-usage` when one is on PATH and fall back to the npx
 * form otherwise -- either way they work immediately after setup.
 */

export type SetupClient = 'claude-code' | 'codex';

export interface SetupChange {
  client: SetupClient;
  /** The config file this change belongs to. */
  path: string;
  /** added | already-present | conflict | removed | not-present | error */
  action: 'added' | 'already-present' | 'conflict' | 'removed' | 'not-present' | 'error';
  /** What the entry is: "MCP server", "status line", "prompt hook", "session-end receipt". */
  entry: string;
  detail: string;
}

export interface SetupReport {
  dryRun: boolean;
  undo: boolean;
  /** Clients that were configured (or, with undo, cleaned). */
  clients: SetupClient[];
  /** Clients skipped because nothing of theirs was found on this machine. */
  notDetected: SetupClient[];
  changes: SetupChange[];
  /** Backup files written, in the order their originals were changed. */
  backups: string[];
  /** True when any file could not be read or written. */
  failed: boolean;
}

export interface SetupOptions {
  /** Restrict to these clients. Default: every client detected on the machine. */
  clients?: SetupClient[];
  dryRun?: boolean;
  undo?: boolean;
  /** Injected in tests so nothing touches the real home directory. */
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Injected in tests; defaults to whether `ai-usage` is on PATH. */
  globalInstall?: boolean;
  now?: Date;
}

const SERVER_NAME = 'ai-usage';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether an executable named `name` is on PATH. */
function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts = platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        accessSync(join(dir, name + ext), constants.X_OK);
        return true;
      } catch {
        /* not here */
      }
    }
  }
  return false;
}

interface Paths {
  claudeJson: string;
  claudeSettings: string;
  codexConfig: string;
  claudeDir: string;
  codexDir: string;
}

function resolvePaths(home: string, env: NodeJS.ProcessEnv): Paths {
  const claudeDir = env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const codexDir = env.CODEX_HOME ?? join(home, '.codex');
  return {
    // `claude mcp add -s user` writes the user-scope servers to ~/.claude.json,
    // beside (not inside) the ~/.claude directory.
    claudeJson: env.AI_USAGE_CLAUDE_JSON ?? join(home, '.claude.json'),
    claudeSettings: env.AI_USAGE_CLAUDE_SETTINGS ?? join(claudeDir, 'settings.json'),
    codexConfig: join(codexDir, 'config.toml'),
    claudeDir,
    codexDir,
  };
}

/** The MCP server entry, in the shape both clients take. */
function mcpEntry(platform: NodeJS.Platform): { command: string; args: string[] } {
  // On native Windows `npx` is `npx.cmd`, which the MCP SDK cannot spawn with
  // shell:false; the cmd /c form is the documented workaround (README).
  return platform === 'win32'
    ? { command: 'cmd', args: ['/c', 'npx', '-y', 'ai-usage-mcp'] }
    : { command: 'npx', args: ['-y', 'ai-usage-mcp'] };
}

/** True when an existing MCP entry already runs this package, however reached. */
function isOurMcpEntry(entry: unknown): boolean {
  if (!isObject(entry)) return false;
  const parts = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])]
    .filter((p): p is string => typeof p === 'string')
    .join(' ');
  return /(^|\s|[/\\])ai-usage-mcp(\s|$)/.test(parts) || parts.trim() === 'ai-usage-mcp';
}

const commandRunning = (sub: string) => new RegExp(`ai-usage\\S*\\s+${sub}(?:\\s|$)`);

class Setup {
  private readonly changes: SetupChange[] = [];
  private readonly backups: string[] = [];
  private failed = false;
  private readonly dryRun: boolean;
  private readonly undo: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly cliCommand: string;
  private readonly stamp: string;

  constructor(
    private readonly paths: Paths,
    options: Required<Pick<SetupOptions, 'dryRun' | 'undo'>> & SetupOptions,
  ) {
    this.dryRun = options.dryRun;
    this.undo = options.undo;
    this.platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const global = options.globalInstall ?? onPath('ai-usage', env, this.platform);
    this.cliCommand = global ? 'ai-usage' : 'npx -y -p ai-usage-mcp ai-usage';
    this.stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  }

  private record(change: SetupChange): void {
    this.changes.push(change);
    if (change.action === 'error') this.failed = true;
  }

  /**
   * Writes `contents` to `path`, backing the original up first. In dry-run
   * nothing is written and no backup is made. The write is a temp file plus
   * rename in the same directory, so a crash mid-write cannot leave a
   * truncated config behind.
   */
  private write(path: string, contents: string): void {
    if (this.dryRun) return;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const backup = `${path}.ai-usage-backup-${this.stamp}`;
      copyFileSync(path, backup);
      this.backups.push(backup);
    }
    const tmp = `${path}.ai-usage-tmp-${process.pid}`;
    writeFileSync(tmp, contents);
    renameSync(tmp, path);
  }

  /**
   * Reads a JSON config file. Returns the parsed object, `{}` when the file
   * does not exist, or undefined after recording an error -- malformed JSON
   * stops that file's setup and the file is left exactly as it was.
   */
  private readJson(
    client: SetupClient,
    path: string,
    entry: string,
  ): Record<string, unknown> | undefined {
    if (!existsSync(path)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      this.record({
        client,
        path,
        entry,
        action: 'error',
        detail:
          `could not parse ${path}: ${(err as Error).message}. ` +
          'Left untouched -- fix the JSON, then run setup again.',
      });
      return undefined;
    }
    if (!isObject(parsed)) {
      this.record({
        client,
        path,
        entry,
        action: 'error',
        detail: `${path} is not a JSON object. Left untouched.`,
      });
      return undefined;
    }
    return parsed;
  }

  private writeJson(path: string, value: Record<string, unknown>): void {
    this.write(path, `${JSON.stringify(value, null, 2)}\n`);
  }

  claudeCode(): void {
    this.claudeMcp();
    this.claudeSettings();
  }

  private claudeMcp(): void {
    const path = this.paths.claudeJson;
    const config = this.readJson('claude-code', path, 'MCP server');
    if (!config) return;
    const servers = isObject(config.mcpServers) ? config.mcpServers : undefined;
    const existing = servers?.[SERVER_NAME];

    if (this.undo) {
      if (existing === undefined) {
        this.record({
          client: 'claude-code',
          path,
          entry: 'MCP server',
          action: 'not-present',
          detail: `no "${SERVER_NAME}" server in mcpServers`,
        });
      } else if (!isOurMcpEntry(existing)) {
        this.record({
          client: 'claude-code',
          path,
          entry: 'MCP server',
          action: 'conflict',
          detail: `"${SERVER_NAME}" no longer runs ai-usage-mcp, so it was left alone`,
        });
      } else {
        delete (servers as Record<string, unknown>)[SERVER_NAME];
        this.writeJson(path, config);
        this.record({
          client: 'claude-code',
          path,
          entry: 'MCP server',
          action: 'removed',
          detail: `removed mcpServers.${SERVER_NAME}`,
        });
      }
      return;
    }

    if (existing !== undefined) {
      this.record(
        isOurMcpEntry(existing)
          ? {
              client: 'claude-code',
              path,
              entry: 'MCP server',
              action: 'already-present',
              detail: `mcpServers.${SERVER_NAME} already runs ai-usage-mcp`,
            }
          : {
              client: 'claude-code',
              path,
              entry: 'MCP server',
              action: 'conflict',
              detail: `mcpServers.${SERVER_NAME} already exists and runs something else; left alone. Rename or remove it, then run setup again.`,
            },
      );
      return;
    }
    if (config.mcpServers !== undefined && !servers) {
      this.record({
        client: 'claude-code',
        path,
        entry: 'MCP server',
        action: 'error',
        detail: 'mcpServers is not an object. Left untouched.',
      });
      return;
    }
    config.mcpServers = { ...(servers ?? {}), [SERVER_NAME]: mcpEntry(this.platform) };
    this.writeJson(path, config);
    this.record({
      client: 'claude-code',
      path,
      entry: 'MCP server',
      action: 'added',
      detail: `added mcpServers.${SERVER_NAME} (npx -y ai-usage-mcp)`,
    });
  }

  private claudeSettings(): void {
    const path = this.paths.claudeSettings;
    const settings = this.readJson('claude-code', path, 'status line');
    if (!settings) return;
    let dirty = false;

    // --- status line -----------------------------------------------------
    const statusLine = isObject(settings.statusLine) ? settings.statusLine : undefined;
    const statusCommand = typeof statusLine?.command === 'string' ? statusLine.command : undefined;
    const oursStatus =
      statusCommand !== undefined && commandRunning('statusline').test(statusCommand);
    if (this.undo) {
      if (statusCommand === undefined) {
        this.record({
          client: 'claude-code',
          path,
          entry: 'status line',
          action: 'not-present',
          detail: 'no statusLine entry',
        });
      } else if (!oursStatus) {
        this.record({
          client: 'claude-code',
          path,
          entry: 'status line',
          action: 'conflict',
          detail: 'statusLine no longer runs ai-usage, so it was left alone',
        });
      } else {
        delete settings.statusLine;
        dirty = true;
        this.record({
          client: 'claude-code',
          path,
          entry: 'status line',
          action: 'removed',
          detail: 'removed statusLine',
        });
      }
    } else if (statusCommand !== undefined) {
      this.record(
        oursStatus
          ? {
              client: 'claude-code',
              path,
              entry: 'status line',
              action: 'already-present',
              detail: `statusLine already runs "${statusCommand}"`,
            }
          : {
              client: 'claude-code',
              path,
              entry: 'status line',
              action: 'conflict',
              detail: `statusLine already runs "${statusCommand}"; left alone. Plan limits are only recorded while ai-usage is the status line.`,
            },
      );
    } else if (settings.statusLine !== undefined && !statusLine) {
      this.record({
        client: 'claude-code',
        path,
        entry: 'status line',
        action: 'error',
        detail: 'statusLine is not an object. Left untouched.',
      });
    } else {
      settings.statusLine = { type: 'command', command: `${this.cliCommand} statusline` };
      dirty = true;
      this.record({
        client: 'claude-code',
        path,
        entry: 'status line',
        action: 'added',
        detail: `added statusLine "${this.cliCommand} statusline" (plan limits, today's cost, cache, context size)`,
      });
    }

    // --- hooks -----------------------------------------------------------
    // The prompt hook (context warning + once-a-day morning brief) and the
    // SessionEnd receipt hook follow the same merge rules as everything else
    // here. The receipt hook's timeout also raises Claude Code's SessionEnd
    // budget from its 1.5s default, which a sync would not fit in.
    const hookSpecs = [
      {
        event: 'UserPromptSubmit',
        entry: 'prompt hook',
        sub: 'hook',
        command: `${this.cliCommand} hook`,
        detail:
          'warns before a prompt re-reads a huge context, and shows the morning brief ' +
          'on the first prompt of the day (AI_USAGE_NO_MORNING_BRIEF=1 turns that off)',
      },
      {
        event: 'SessionEnd',
        entry: 'session-end receipt',
        sub: 'receipt',
        command: `${this.cliCommand} receipt --hook`,
        detail:
          "one-line receipt when a session ends: today's tokens and waste vs yesterday, " +
          'limit pace, one action (AI_USAGE_NO_RECEIPT=1 turns it off)',
      },
    ] as const;
    for (const spec of hookSpecs) {
      const hooks = isObject(settings.hooks) ? settings.hooks : undefined;
      const matchers: unknown[] | undefined = Array.isArray(hooks?.[spec.event])
        ? (hooks[spec.event] as unknown[])
        : undefined;
      const present = (matchers ?? []).some(
        (m) =>
          isObject(m) &&
          Array.isArray(m.hooks) &&
          m.hooks.some(
            (h) =>
              isObject(h) &&
              typeof h.command === 'string' &&
              commandRunning(spec.sub).test(h.command),
          ),
      );
      if (this.undo) {
        if (!present) {
          this.record({
            client: 'claude-code',
            path,
            entry: spec.entry,
            action: 'not-present',
            detail: `no ai-usage hook under hooks.${spec.event}`,
          });
        } else {
          const kept = (matchers ?? [])
            .map((m) => {
              if (!isObject(m) || !Array.isArray(m.hooks)) return m;
              return {
                ...m,
                hooks: m.hooks.filter(
                  (h) =>
                    !(
                      isObject(h) &&
                      typeof h.command === 'string' &&
                      commandRunning(spec.sub).test(h.command)
                    ),
                ),
              };
            })
            .filter((m) => !isObject(m) || !Array.isArray(m.hooks) || m.hooks.length > 0);
          if (hooks) {
            if (kept.length > 0) hooks[spec.event] = kept;
            else delete hooks[spec.event];
            if (Object.keys(hooks).length === 0) delete settings.hooks;
          }
          dirty = true;
          this.record({
            client: 'claude-code',
            path,
            entry: spec.entry,
            action: 'removed',
            detail: `removed the ai-usage ${spec.event} hook`,
          });
        }
      } else if (present) {
        this.record({
          client: 'claude-code',
          path,
          entry: spec.entry,
          action: 'already-present',
          detail: `an ai-usage hook is already under hooks.${spec.event}`,
        });
      } else if (
        (settings.hooks !== undefined && !hooks) ||
        (hooks?.[spec.event] !== undefined && !matchers)
      ) {
        this.record({
          client: 'claude-code',
          path,
          entry: spec.entry,
          action: 'error',
          detail: `hooks.${spec.event} is not the shape Claude Code writes. Left untouched.`,
        });
      } else {
        settings.hooks = {
          ...(hooks ?? {}),
          [spec.event]: [
            ...(matchers ?? []),
            { hooks: [{ type: 'command', command: spec.command, timeout: 10 }] },
          ],
        };
        dirty = true;
        this.record({
          client: 'claude-code',
          path,
          entry: spec.entry,
          action: 'added',
          detail: `added ${spec.event} hook "${spec.command}" (${spec.detail})`,
        });
      }
    }

    if (dirty) this.writeJson(path, settings);
  }

  codex(): void {
    const path = this.paths.codexConfig;
    const header = `[mcp_servers.${SERVER_NAME}]`;
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const section = existing === undefined ? undefined : tomlSection(existing, header);

    if (this.undo) {
      if (existing === undefined || !section) {
        this.record({
          client: 'codex',
          path,
          entry: 'MCP server',
          action: 'not-present',
          detail: `no ${header} table`,
        });
      } else if (!tomlRunsAiUsage(section.body)) {
        this.record({
          client: 'codex',
          path,
          entry: 'MCP server',
          action: 'conflict',
          detail: `${header} no longer runs ai-usage-mcp, so it was left alone`,
        });
      } else {
        const kept = (existing.slice(0, section.start) + existing.slice(section.end)).replace(
          /\n{3,}/g,
          '\n\n',
        );
        this.write(path, kept);
        this.record({
          client: 'codex',
          path,
          entry: 'MCP server',
          action: 'removed',
          detail: `removed the ${header} table`,
        });
      }
      return;
    }

    if (section) {
      this.record(
        tomlRunsAiUsage(section.body)
          ? {
              client: 'codex',
              path,
              entry: 'MCP server',
              action: 'already-present',
              detail: `${header} already runs ai-usage-mcp`,
            }
          : {
              client: 'codex',
              path,
              entry: 'MCP server',
              action: 'conflict',
              detail: `${header} already exists and runs something else; left alone. Rename or remove it, then run setup again.`,
            },
      );
      return;
    }

    const entry = mcpEntry(this.platform);
    const table =
      `${header}\ncommand = ${JSON.stringify(entry.command)}\n` +
      `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]\n`;
    const base = existing ?? '';
    const separator =
      base === '' || base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n';
    this.write(path, base + separator + table);
    this.record({
      client: 'codex',
      path,
      entry: 'MCP server',
      action: 'added',
      detail: `added the ${header} table (npx -y ai-usage-mcp)`,
    });
  }

  report(clients: SetupClient[], notDetected: SetupClient[]): SetupReport {
    return {
      dryRun: this.dryRun,
      undo: this.undo,
      clients,
      notDetected,
      changes: this.changes,
      backups: this.backups,
      failed: this.failed,
    };
  }
}

/**
 * The span of one TOML table: from its header line to the next table header
 * (or end of file). Text-level on purpose -- re-serialising someone's
 * config.toml would strip their comments and reorder their keys.
 */
function tomlSection(
  text: string,
  header: string,
): { start: number; end: number; body: string } | undefined {
  const lines = text.split('\n');
  let offset = 0;
  let start: number | undefined;
  let bodyStart = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (start === undefined) {
      if (trimmed === header) {
        start = offset;
        bodyStart = offset + line.length + 1;
      }
    } else if (/^\[[^\]]+\]$/.test(trimmed)) {
      return { start, end: offset, body: text.slice(bodyStart, offset) };
    }
    offset += line.length + 1;
  }
  if (start === undefined) return undefined;
  return { start, end: text.length, body: text.slice(bodyStart) };
}

/** Whether a TOML table body launches this package. */
function tomlRunsAiUsage(body: string): boolean {
  return /(^|[\s"'/\\])ai-usage-mcp([\s"']|$)/m.test(body);
}

/**
 * Runs setup (or its undo). With no `clients` given, every client detected on
 * the machine is configured -- detection is the client's own config directory
 * or file existing, so setup never creates config for a client nobody uses.
 * Naming a client explicitly configures it whether detected or not.
 */
export function runSetup(options: SetupOptions = {}): SetupReport {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const paths = resolvePaths(home, env);

  const detected: Record<SetupClient, boolean> = {
    'claude-code':
      existsSync(paths.claudeDir) ||
      existsSync(paths.claudeJson) ||
      existsSync(paths.claudeSettings),
    codex: existsSync(paths.codexDir) || existsSync(paths.codexConfig),
  };
  const all: SetupClient[] = ['claude-code', 'codex'];
  const clients = options.clients ?? all.filter((c) => detected[c]);
  const notDetected = options.clients ? [] : all.filter((c) => !detected[c]);

  const setup = new Setup(paths, {
    ...options,
    dryRun: options.dryRun ?? false,
    undo: options.undo ?? false,
  });
  for (const client of clients) {
    if (client === 'claude-code') setup.claudeCode();
    else setup.codex();
  }
  return setup.report(clients, notDetected);
}

/** Whether an MCP entry object is deep-equal to what setup would write. Exported for tests. */
export function setupMcpEntry(platform: NodeJS.Platform): { command: string; args: string[] } {
  return mcpEntry(platform);
}
