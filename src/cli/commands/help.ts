export const HELP_TEXT = `ai-usage -- local token usage and cost across coding agents

Usage: ai-usage <command> [options]

Commands:
  setup                 Wire the MCP server, status line and prompt hook into
                        Claude Code and Codex in one command. Merges into the
                        existing config (backed up first), never overwrites a
                        different entry. --dry-run previews, --undo removes,
                        --client claude-code|codex names one client.
  glance                Today's limit pace, cache hit rate, waste and the one
                        action worth taking now (same as daily_glance)
  receipt               One line: today's tokens and waste vs yesterday, limit
                        pace, one action. Setup wires it to Claude Code's
                        SessionEnd hook (--hook form); AI_USAGE_NO_RECEIPT=1 off.
  brief                 One line: yesterday's waste, its biggest cache break,
                        today's one action. The prompt hook shows it on the
                        first prompt of the day; AI_USAGE_NO_MORNING_BRIEF=1 off.
  guard                 Budget guard: warn before expensive work. Needs
                        --amount and --basis; exits 1 when already over.
  report                Verdict, where usage went, what to change (same as usage_report)
                        Defaults to the last 7 days.
  status                Collectors, data stores, database path, record counts, last sync
  sync                  Run the collectors and store what they find
  stats                 Totals for a period, split by client   (same numbers as the usage_summary MCP tool)
  models                Per-model tokens and cost              (same as model_usage)
  clients               Per-client tokens and cost             (same as client_usage)
  projects              Per-project tokens and cost            (same as project_usage)
  sessions              Recent sessions                        (same as recent_sessions)
  session <id>          One session in detail                  (same as session_usage)
  daily                 Per-day breakdown                      (same as daily_usage)
  breakdown             Two or more dimensions at once         (same as usage_breakdown)
  counterfactual        These tokens on another model          (same as counterfactual_cost)
  budget                Spend against a target, with run rate and projection
  limits                Pro/Max 5-hour and weekly limit usage   (same as plan_usage)
  statusline            One line for Claude Code's status bar; also keeps the
                        plan-limit readings \`limits\` reports. Reads Claude Code's
                        status-line JSON on stdin. Ends with the session's context
                        size (ctx 77k), yellow from --ctx-warn, red from --ctx-limit.
  hook                  Claude Code UserPromptSubmit hook: warns Claude and you when the
                        session's context is at or above --ctx-limit, and shows the
                        morning brief on the first prompt of the day. Silent otherwise,
                        always exits 0. Only that first prompt opens the database.
  export                One row per stored turn, as CSV or JSON Lines
  import <file>         Merge JSON Lines from another machine (idempotent)
  prune                 Remove records older than a date (dry run without --yes)
  vacuum                Compact the database file after a prune
  verify                Re-read the source data and diff it against the local database
  version               Print the installed version
  help                  Show this text

Period options (default: all time):
  --today               Just today, local time
  --days N              Last N days, from local midnight
  --since <ISO>         Explicit start (inclusive)
  --until <ISO>         Explicit end (exclusive)
  --compare previous    stats only: also report the equal-length window before this one,
                        with the delta. Needs a period of fixed length: --days, --today,
                        or --since AND --until. Open-ended (--since alone, --until alone,
                        all time) has no window before it and is rejected, not ignored.
  --grain <g>           daily only: hour | day | hour-of-day (default day).
                        hour-of-day collapses every day onto one 24-slot local clock.
  --by a,b              breakdown only: up to 3 of client, model, provider, project,
                        session, day, hour, hour-of-day. Crosses them in one query.

Scope options (repeatable, or comma-separated; each matches ANY value given):
  --client <name>       claude-code | opencode | codex
  --model <id>          Restrict to these models      (--model a,b or --model a --model b)
  --project <path>      Restrict to these projects (their working directories)
  --target-models a,b   counterfactual only: models to price the selected tokens AGAINST.
                        Not a filter -- \`--model\` chooses which turns, this chooses the
                        rates. (\`--models\` is an accepted alias.)

List options (sessions, models, projects, clients):
  --limit N             Rows to return
  --offset N            Rows to skip, for paging. Output tells you the next offset.
  --sort <key>          tokens | reported-cost | estimated-cost | records | sessions | recent
                        Default: recent for sessions, tokens elsewhere. There is no plain
                        \`cost\`: reported and estimated cost are never summed, so ordering by
                        one sorts every row priced on the other basis as $0.
  --no-subagents        Exclude subagent/sidechain turns (included by default)
  --all-stores          Read every detected data store, not only the one the client itself uses
  --full                Ignore saved sync cursors and re-read everything
  --json                Emit JSON instead of text
  --share               report only: an anonymised card of the aggregate shares,
                        safe to paste in public (no session titles, branches,
                        project paths or session ids). Not with --json/--field.
  --no-color            statusline only: no ANSI colour (NO_COLOR=1 does the same)
  --ctx-warn <n>        statusline, hook: context size where \`ctx\` turns yellow. Takes 150k,
                        1.5m or 150000. Default 150k; AI_USAGE_CTX_WARN sets it too.
  --ctx-limit <n>       statusline, hook: context size where compacting is advised (red, and
                        the hook speaks up). Default 250k; AI_USAGE_CTX_LIMIT sets it too.

Scripting options:
  --field <path>        Print ONE value from the JSON result and nothing else, so a shell
                        can use it without jq. e.g. --field overall.cost.estimated
  --fail-over <n>       Exit 1 when --field's value exceeds n. Requires --field: there is
                        no default, because reported and estimated cost are never summed
                        and a default would ignore every record priced the other way.
  --format <f>          export only: csv (default) | jsonl. --csv is shorthand for csv.

Lifecycle options:
  --before <ISO>        prune only: remove records BEFORE this instant (exclusive), so
                        --before 2026-01-01 removes 2025 and keeps New Year's Day.
  --yes                 prune only: actually delete. Without it, prune is a dry run.

Setup options (setup command):
  --dry-run             Print exactly what would change; write nothing.
  --undo                Remove only the entries setup adds.
  --client <name>       claude-code | codex (default: every client detected).

Budget options (budget and guard commands):
  --amount N            The target, in USD. Required.
  --basis <b>           reported | estimated. Required -- the two are never summed, so a
                        budget with no stated basis is a budget against nothing.
  --period <p>          month (default) | week. Calendar periods only: a projection needs
                        a period end to aim at, which a rolling window has not got.
                        \`budget\` exits 1 when spend already exceeds the target.

Examples:
  ai-usage setup                    # one command: MCP + status line + hook
  ai-usage setup --dry-run          # preview first, write nothing
  ai-usage glance                   # limit pace, cache, waste today, next action
  ai-usage receipt                  # today's line, as the SessionEnd hook shows it
  ai-usage brief                    # yesterday's line, as the morning brief shows it
  ai-usage guard --amount 500 --basis estimated
  ai-usage sync
  ai-usage stats --today
  ai-usage stats --days 7
  ai-usage models --days 30 --client claude-code
  ai-usage projects --days 30
  ai-usage stats --days 7 --compare previous
  ai-usage daily --days 7 --grain hour
  ai-usage daily --days 30 --grain hour-of-day
  ai-usage breakdown --by project,day --days 30
  ai-usage breakdown --by model,day --days 7 --sort estimated-cost
  ai-usage sessions --limit 5
  ai-usage sessions --sort estimated-cost --limit 5     # the costliest, not the latest
  ai-usage projects --sort estimated-cost --limit 10
  ai-usage sessions --limit 100 --offset 100            # page two
  ai-usage models --model claude-opus-5,claude-sonnet-5
  ai-usage counterfactual --today --target-models claude-sonnet-5,claude-haiku-4-5
  ai-usage counterfactual --model claude-opus-5 --target-models claude-sonnet-5
  ai-usage budget --amount 500 --basis estimated
  ai-usage budget --amount 20 --basis reported --period week
  ai-usage export --days 30 > usage.csv
  ai-usage export --format jsonl > laptop.jsonl   # then, on the desktop:
  ai-usage import laptop.jsonl
  ai-usage prune --before 2026-01-01              # dry run
  ai-usage prune --before 2026-01-01 --yes && ai-usage vacuum
  ai-usage stats --today --field overall.cost.estimated
  ai-usage stats --today --field overall.cost.estimated --fail-over 25   # exit 1 if over
  ai-usage report --share          # anonymised card to paste in public
  ai-usage limits
  ai-usage verify

Status line: \`ai-usage setup\` adds it (and the MCP server and hook) for you.
By hand, add this to ~/.claude/settings.json, after \`npm i -g ai-usage-mcp\`:
  "statusLine": { "type": "command", "command": "ai-usage statusline" }
Claude Code passes it your plan-limit usage; \`ai-usage limits\` reports what it kept.

Context warning: every turn re-sends the whole conversation, so a long session gets costly.
Add this beside statusLine to be told before it does (the status line shows \`ctx 77k\`):
  "hooks": { "UserPromptSubmit": [ { "hooks": [
    { "type": "command", "command": "ai-usage hook", "timeout": 10 } ] } ] }

Notes:
  \`status\` also checks npm for a newer version, at most once a day. It sends no
  data, gives up after 1.5s offline, and \`AI_USAGE_NO_UPDATE_CHECK=1\` disables it.

  \`sync\` also downloads LiteLLM's public price list, at most once a day, to price
  Claude models released after the built-in table. It only fills models the table
  lacks, sends no data, and \`AI_USAGE_NO_PRICING_REFRESH=1\` disables it (as does
  \`AI_USAGE_NO_UPDATE_CHECK=1\`).

  After a report on a terminal, one line asks for a GitHub star -- once per
  machine, on stderr, never in a pipe or CI. AI_USAGE_NO_STAR_PROMPT=1 turns
  it off. Nothing is sent anywhere.

  Cost from OpenCode is what OpenCode reported. Cost for Claude Code and Codex is
  an API-equivalent estimate from a versioned pricing table, because neither
  records a cost -- on a subscription your marginal cost per request is $0. The
  two are never added together.
`;
