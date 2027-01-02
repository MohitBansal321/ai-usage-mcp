import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup } from '../../src/services/setup-service.js';
import { formatSetup } from '../../src/services/formatter.js';
import { tempDir } from '../fixtures/build-fixtures.js';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function home(): string {
  dir = tempDir('setup-');
  return dir;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const NOW = new Date('2026-12-20T12:00:00Z');

describe('ai-usage setup', () => {
  it('configures detected clients, merging into existing config and backing it up', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    mkdirSync(join(h, '.codex'), { recursive: true });
    writeFileSync(
      join(h, '.claude.json'),
      JSON.stringify({ mcpServers: { other: { command: 'other-server' } }, theme: 'dark' }),
    );
    writeFileSync(
      join(h, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'opus',
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
      }),
    );
    writeFileSync(join(h, '.codex', 'config.toml'), '# my codex config\nmodel = "gpt-5"\n');

    const report = runSetup({
      homeDir: h,
      env: {},
      platform: 'linux',
      globalInstall: true,
      now: NOW,
    });
    expect(report.failed).toBe(false);
    expect(report.clients).toEqual(['claude-code', 'codex']);
    expect(report.changes.filter((c) => c.action === 'added')).toHaveLength(5);

    const claudeJson = readJson(join(h, '.claude.json'));
    expect(claudeJson.theme).toBe('dark');
    expect(claudeJson.mcpServers).toEqual({
      other: { command: 'other-server' },
      'ai-usage': { command: 'npx', args: ['-y', 'ai-usage-mcp'] },
    });

    const settings = readJson(join(h, '.claude', 'settings.json'));
    expect(settings.model).toBe('opus');
    expect(settings.statusLine).toEqual({ type: 'command', command: 'ai-usage statusline' });
    const hooks = settings.hooks as Record<string, unknown[]>;
    expect(hooks.Stop).toHaveLength(1);
    expect(JSON.stringify(hooks.UserPromptSubmit)).toContain('ai-usage hook');
    expect(JSON.stringify(hooks.SessionEnd)).toContain('ai-usage receipt --hook');

    const toml = readFileSync(join(h, '.codex', 'config.toml'), 'utf8');
    expect(toml).toContain('# my codex config');
    expect(toml).toContain('[mcp_servers.ai-usage]');
    expect(toml).toContain('args = ["-y", "ai-usage-mcp"]');

    // Every pre-existing file that changed has a backup holding the original.
    expect(report.backups).toHaveLength(3);
    for (const backup of report.backups) expect(existsSync(backup)).toBe(true);
    expect(readFileSync(report.backups[2] as string, 'utf8')).toContain('# my codex config');
  });

  it('is idempotent: a second run changes nothing and makes no backups', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    mkdirSync(join(h, '.codex'), { recursive: true });
    runSetup({ homeDir: h, env: {}, platform: 'linux', globalInstall: false, now: NOW });
    const before = readFileSync(join(h, '.claude', 'settings.json'), 'utf8');

    const again = runSetup({
      homeDir: h,
      env: {},
      platform: 'linux',
      globalInstall: false,
      now: NOW,
    });
    expect(again.changes.every((c) => c.action === 'already-present')).toBe(true);
    expect(again.backups).toEqual([]);
    expect(readFileSync(join(h, '.claude', 'settings.json'), 'utf8')).toBe(before);
    // No global install: status line and hook use the npx form, which works anyway.
    expect(before).toContain('npx -y -p ai-usage-mcp ai-usage statusline');
  });

  it('--dry-run writes nothing, not even backups', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    writeFileSync(join(h, '.claude.json'), '{}');
    const report = runSetup({ homeDir: h, env: {}, platform: 'linux', dryRun: true, now: NOW });
    expect(report.changes.some((c) => c.action === 'added')).toBe(true);
    expect(readFileSync(join(h, '.claude.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(h, '.claude', 'settings.json'))).toBe(false);
    expect(readdirSync(h).filter((f) => f.includes('backup'))).toEqual([]);
    expect(formatSetup(report)).toContain('dry run');
  });

  it('never clobbers a different status line or MCP entry; reports a conflict', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    writeFileSync(
      join(h, '.claude.json'),
      JSON.stringify({ mcpServers: { 'ai-usage': { command: 'my-own-server' } } }),
    );
    writeFileSync(
      join(h, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'my-statusline' } }),
    );
    const report = runSetup({ homeDir: h, env: {}, platform: 'linux', now: NOW });
    const conflicts = report.changes.filter((c) => c.action === 'conflict');
    expect(conflicts.map((c) => c.entry)).toEqual(['MCP server', 'status line']);
    expect(readJson(join(h, '.claude.json')).mcpServers).toEqual({
      'ai-usage': { command: 'my-own-server' },
    });
    expect(readJson(join(h, '.claude', 'settings.json')).statusLine).toEqual({
      type: 'command',
      command: 'my-statusline',
    });
    // The hooks, which conflict with nothing, are still added.
    expect(report.changes.find((c) => c.entry === 'prompt hook')?.action).toBe('added');
    expect(report.changes.find((c) => c.entry === 'session-end receipt')?.action).toBe('added');
  });

  it('leaves malformed JSON byte-identical and reports the error', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    const broken = '{ "mcpServers": ';
    writeFileSync(join(h, '.claude.json'), broken);
    const report = runSetup({ homeDir: h, env: {}, platform: 'linux', now: NOW });
    expect(report.failed).toBe(true);
    expect(report.changes[0]?.action).toBe('error');
    expect(readFileSync(join(h, '.claude.json'), 'utf8')).toBe(broken);
  });

  it('--undo removes only what setup added, keeping everything else', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    mkdirSync(join(h, '.codex'), { recursive: true });
    writeFileSync(
      join(h, '.codex', 'config.toml'),
      'model = "gpt-5"\n\n[projects."/work"]\ntrust_level = "trusted"\n',
    );
    runSetup({ homeDir: h, env: {}, platform: 'linux', globalInstall: true, now: NOW });

    const report = runSetup({ homeDir: h, env: {}, platform: 'linux', undo: true, now: NOW });
    expect(report.changes.filter((c) => c.action === 'removed')).toHaveLength(5);
    expect(readJson(join(h, '.claude.json')).mcpServers).toEqual({});
    const settings = readJson(join(h, '.claude', 'settings.json'));
    expect(settings.statusLine).toBeUndefined();
    expect(settings.hooks).toBeUndefined();
    const toml = readFileSync(join(h, '.codex', 'config.toml'), 'utf8');
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain('[projects."/work"]');
    expect(toml).not.toContain('ai-usage');
  });

  it('skips clients that are not detected, unless named explicitly', () => {
    const h = home();
    const report = runSetup({ homeDir: h, env: {}, platform: 'linux', now: NOW });
    expect(report.clients).toEqual([]);
    expect(report.notDetected).toEqual(['claude-code', 'codex']);
    expect(formatSetup(report)).toContain('No Claude Code or Codex config found');

    const named = runSetup({
      homeDir: h,
      env: {},
      platform: 'linux',
      clients: ['codex'],
      now: NOW,
    });
    expect(named.clients).toEqual(['codex']);
    expect(existsSync(join(h, '.codex', 'config.toml'))).toBe(true);
  });

  it('uses the cmd /c form on Windows', () => {
    const h = home();
    mkdirSync(join(h, '.claude'), { recursive: true });
    runSetup({ homeDir: h, env: {}, platform: 'win32', clients: ['claude-code'], now: NOW });
    expect(readJson(join(h, '.claude.json')).mcpServers).toEqual({
      'ai-usage': { command: 'cmd', args: ['/c', 'npx', '-y', 'ai-usage-mcp'] },
    });
  });
});
