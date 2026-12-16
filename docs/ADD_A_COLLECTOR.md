# Adding a collector for a new coding agent

Claude Code, OpenCode and Codex CLI are supported. Gemini CLI, Cursor,
GitHub Copilot CLI, Windsurf and others are not — yet. A collector is the
most valuable contribution this project can receive, and it is sized for
one evening plus review. This guide is the checklist; [AGENTS.md](../AGENTS.md)
and [CONTRIBUTING.md](../CONTRIBUTING.md) hold the rules it rests on.

## The two rules that decide whether it merges

1. **Never fabricate a number.** If the source does not record a value, it
   surfaces as unavailable, never as `0`. Cost is `reported` (the client
   said so), `estimated` (priced from the table) or `unavailable`, and the
   two are never added together.
2. **Nothing leaves the machine, and no conversation content is read.**
   Collect token counts, model ids, timestamps, session ids and project
   paths. Skip prompts, completions, tool inputs and file contents. No new
   network code.

## Before writing code: look at real data

Every client's on-disk format is internal and unversioned, and each of the
three existing ones contained a trap that produced badly wrong numbers
when taken at face value (see [DATA_SOURCES.md](DATA_SOURCES.md)). So:

1. Find where your client keeps its history on disk. Prefer a database or
   log file it writes itself; never parse its TUI/`stats` output.
2. Inspect real files from your own machine. Answer, in writing, in
   DATA_SOURCES.md (same pull request):
   - Is one record one turn, or one line per content block repeating a
     usage object? (Claude Code is the second; naive summing inflates
     2–3×.)
   - Are cached tokens inside or beside the input count? Is reasoning
     inside or beside output? Each client answers differently, and
     `totalTokens` is computed per client for exactly this reason.
   - Are there rollup/summary rows that can go stale, duplicate events
     with unchanged totals, or placeholder models to exclude?
   - Does it record cost itself, or must cost be estimated?
   - How are subagent/sidechain turns marked — a flag, a path, a parent id?
3. Open live databases **read-only**; fall back to a temporary snapshot
   copy (`.db` + `-wal` + `-shm`) only if a read-only open fails.

If you cannot answer those from real data, open an issue with what you
found instead — that is still a useful contribution.

## The code, in order

1. **Client id.** Add it to `CLIENT_IDS` in `src/models/usage-record.ts`.
   TypeScript will then point at every place that must learn about it.
2. **Collector.** Create `src/collectors/<client>/collector.ts`
   implementing `UsageCollector` (`isAvailable`, `collect`) from
   `src/models/usage-record.ts`. Model it on the closest existing one:
   `codex/` for JSONL session files, `opencode/` for a SQLite store.
   - Record ids must be stable and derived from source identifiers, so
     re-sync is idempotent and two machines merge without double-counting.
   - Honour the cursor: incremental sync must not re-read everything, and
     an unrecognised cursor means "no cursor", never a crash.
   - Read files only up to the size you listed (see `readUpTo` in
     `src/collectors/collector.ts`), so a session still being written
     cannot make `verify` report a mismatch.
   - An `AI_USAGE_<CLIENT>_...` environment override for the store path,
     like the existing collectors — tests isolate themselves with these
     and must never touch a real home directory.
3. **Wire it in** where the other collectors are constructed (search for
   the Codex collector's construction) and in `ai-usage status` output if
   it needs anything client-specific.
4. **Verify support.** `ai-usage verify` re-reads each source with a
   second, independent implementation and diffs it against the database.
   Add your client's independent reading; it must report a zero delta on
   your real data. A collector without a verifier does not merge — it is
   how this project knows its numbers are right.
5. **Prices.** If your client's models are missing from
   `src/pricing/tables/`, add them dated and versioned, or leave them
   unpriced: unpriced is honest, a guessed price is not.
6. **Docs.** DATA_SOURCES.md section (above), README compatibility table
   with the client version you verified against, and this list.

## Tests

- A fixture builder in `tests/fixtures/build-fixtures.ts` that writes a
  small, synthetic store in your client's real format — including its
  trap (duplicated lines, stale rollup, repeated events…).
- Collector tests under `tests/collectors/` proving the trap is handled:
  the fixture's known totals come out exactly, and re-collecting changes
  nothing.
- `npm run check` green: typecheck, lint, format, build, tests — exactly
  what CI runs. Build before testing; some tests spawn `dist/`.

## Opening the pull request

Say which client version wrote the data you verified against, paste your
`ai-usage verify` output (zero delta), and keep conversation content out
of the PR. Small and correct beats broad: one client, one format, proven.
