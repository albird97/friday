# Claude provider: Messages API or Claude Agent SDK

Friday runs each Claude turn through one of two providers (`src/ai/`), chosen with `FRIDAY_AI_PROVIDER` in `.env`:

| Provider | What it does | Bills |
|---|---|---|
| `anthropic-api` (default) | Calls the Claude Messages API directly, as Friday always has. | `ANTHROPIC_API_KEY` |
| `claude-agent-sdk` | Runs the turn through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), i.e. Claude Code as a library, with Friday's own tools served to it over an in-process MCP server. | `ANTHROPIC_API_KEY` |

Everything else stays as it was: WhatsApp in and out, prompts, history, memories, reminders and schedules, the
database and every tool. Both providers keep one conversation per chat, carry a summary into the next one, learn
long-term memories, cache the prompt for an hour and record token use and cost the same way (with one gap for
`claude-agent-sdk`, under Known limitations).

## Why the Agent SDK can't use a Claude subscription here

Anthropic's documentation for the Agent SDK says to authenticate with an API key (or Bedrock, Vertex AI or Azure), and
that third-party products, agents built on the Agent SDK included, may not offer claude.ai sign-in or use its rate
limits unless Anthropic has approved it. A Pro/Max subscription is for the subscriber's own use of Anthropic's apps.
Friday answers many people over WhatsApp, so it may not run on one. **Switching provider does not move Friday off API
billing and does not save money.** Its value is having Claude Code's agent loop and the switch ready if Anthropic
ever offers an approved option.

The provider enforces this three ways:

- Claude Code gets a minimal environment of its own: `ANTHROPIC_API_KEY` (and `ANTHROPIC_BASE_URL` if set), never
  `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN` or any other secret from Friday's `.env`.
- Its settings folder is `data/claude-agent/` (`CLAUDE_AGENT_DIR`), never the server user's `~/.claude`, so no stored
  claude.ai sign-in can be picked up. No settings files are loaded (`settingSources: []`).
- If Claude Code reports any credential other than `ANTHROPIC_API_KEY` (`apiKeySource`), the turn is aborted.

## What Claude Code is allowed to do

Only Friday's tools (as `mcp__friday__<name>`, with the same checks as before: who may use what, in which chat) and
Claude Code's own `WebSearch` and `WebFetch`. Shell, file reading and writing, subagents, notebooks and every other
built-in tool are switched off and also denied by name. WhatsApp text only ever reaches Claude Code as message
content on stdin: never as a command-line argument and never through a shell.

## Before you switch: memory

Each running turn is a Claude Code process of roughly 250–300 MB, next to Friday's own ~180 MB. Friday's service is
capped at `MemoryHigh=400M` / `MemoryMax=480M` (`scripts/linux-service.sh`) after the 6 Nov 2026 incident, so the cap
must go up first, and the server must have that memory to spare: Friday shares a 2 GB server with onehub (PostgreSQL,
Redis, php-fpm, queue workers). Check with `free -m` that at least ~500 MB is available at busy times. If it isn't,
stay on `anthropic-api`. `CLAUDE_AGENT_MAX_CONCURRENT=1` (the default) runs one turn at a time; other chats wait their
turn.

## Switching on (on the server)

These steps restart Friday and change its `.env`: do them yourself, when you've decided to.

1. Deploy the code (still on `anthropic-api`; adds three database columns, harmless to older code):

   ```bash
   sudo /opt/friday/app/scripts/linux-service.sh update
   ```

2. Try one real turn through Claude Code, without WhatsApp. It runs in its own temporary folder, never Friday's
   `data/`, and costs a fraction of a cent:

   ```bash
   cd /opt/friday/app && sudo -u friday env HOME=/opt/friday PATH=/opt/friday/node/bin:/usr/bin:/bin npm run ai:check -- claude-agent-sdk
   ```

   It must end with `Claude answered "OK" in … ms.` and exit 0.

3. Raise the memory cap with a drop-in (survives `linux-service.sh update`, which rewrites the unit itself):

   ```bash
   sudo mkdir -p /etc/systemd/system/friday.service.d
   printf '[Service]\nMemoryHigh=800M\nMemoryMax=900M\n' | sudo tee /etc/systemd/system/friday.service.d/claude-agent.conf
   sudo systemctl daemon-reload
   ```

4. Choose the provider in `.env`, with the Messages API as fallback when Claude Code can't start or crashes before
   saying or doing anything (first check the two settings aren't there already):

   ```bash
   sudo grep -n '^FRIDAY_AI_' /opt/friday/app/.env
   printf 'FRIDAY_AI_PROVIDER=claude-agent-sdk\nFRIDAY_AI_FALLBACK=anthropic-api\n' | sudo -u friday tee -a /opt/friday/app/.env
   ```

   `ANTHROPIC_API_KEY` stays as it is: both providers use it.

5. Restart and watch the start:

   ```bash
   sudo /opt/friday/app/scripts/linux-service.sh restart
   sudo journalctl -u friday -n 40 -o cat
   ```

   Look for `Claude provider: claude-agent-sdk, falling back to anthropic-api` and no `Claude provider problem:` line.

## Checking it works

- Message Friday on WhatsApp, then ask a follow-up ("what did I just ask?"), set a reminder for two minutes from now
  and wait for it.
- `/status` (admin) shows `Penyedia Claude: claude-agent-sdk (cadangan: anthropic-api)`.
- The dashboard's Biaya section keeps counting tokens and cost per person.
- `systemctl show friday -p MemoryCurrent -p MemoryHigh -p MemoryMax` while a turn runs: well under `MemoryHigh`.
- `sudo journalctl -u friday -o cat | grep -E 'falling back|claude-agent'`: a fallback now and then is fine, every turn
  falling back means Claude Code isn't working (see Troubleshooting).

## Rolling back

To the Messages API, keeping the new code (takes effect at the restart; conversations continue from a recap):

```bash
sudo -u friday sed -i '/^FRIDAY_AI_PROVIDER=/d;/^FRIDAY_AI_FALLBACK=/d' /opt/friday/app/.env
sudo rm -f /etc/systemd/system/friday.service.d/claude-agent.conf
sudo systemctl daemon-reload
sudo /opt/friday/app/scripts/linux-service.sh restart
```

Then, optionally, remove Claude Code's copies of the conversations: `sudo rm -rf /opt/friday/app/data/claude-agent`.

To the previous code as well: revert the merge on `main` in the repository (`git revert -m 1 <merge commit>`), push,
then `sudo /opt/friday/app/scripts/linux-service.sh update`. The database columns added by this change
(`sessions.agent_session`, `sessions.summary`, `token_usage.at`) can stay: older code ignores them.

## Settings

| Setting | Default | |
|---|---|---|
| `FRIDAY_AI_PROVIDER` | `anthropic-api` | `anthropic-api` or `claude-agent-sdk` |
| `FRIDAY_AI_FALLBACK` | empty | Tried when the provider fails before saying anything or running a tool, so nothing is sent or done twice. Only for crashes, Claude Code missing, server errors and an authentication failure of the provider itself; never for rate limits, quota or timeouts |
| `FRIDAY_AI_TIMEOUT_SECONDS` | `600` | One turn's limit (for `anthropic-api`, each request's) |
| `CLAUDE_AGENT_MAX_CONCURRENT` | `1` | Claude Code processes at once |
| `CLAUDE_AGENT_IDLE_SECONDS` | `90` | Keeps a finished Claude Code process warm for quick follow-up turns in the same chat; evicted immediately when another chat needs the slot or the session resets (`0` = close after every turn) |
| `CLAUDE_AGENT_TOOL_SEARCH` | `auto` | `auto` (enables Claude Code's deferred tool search when a chat has >= 25 Friday MCP tools), `on` or `off` |
| `FRIDAY_MAX_TURN_USD` | `0` | Optional per-turn cost guard in USD (`claude-agent-sdk`); `0` = unlimited |
| `FRIDAY_MAX_TASK_USD` | `0` | Tighter per-turn cost guard for scheduled tasks and non-contact group guests; `0` = uses `FRIDAY_MAX_TURN_USD` |
| `FRIDAY_PROGRESS_AFTER_SECONDS` | `12` | Sends/updates a live progress note in WhatsApp when slow tool steps run longer than this before replying (`0` = off) |
| `CLAUDE_AGENT_DIR` | `data/claude-agent` | Claude Code's settings and conversation copies |
| `CLAUDE_AGENT_EXECUTABLE` | empty | A Claude Code executable instead of the one bundled with the SDK |
| `FRIDAY_SUMMARY_MODEL` | `claude-haiku-5-5` | Writes the summary that carries into the next conversation; empty = only the last messages carry over |
| `FRIDAY_AUTO_MEMORY` | `on` | Learn lasting facts as each conversation ends |
| `USAGE_LIMIT_5H_TOKENS`, `USAGE_LIMIT_WEEK_TOKENS` | `0` | The dashboard's token budget for any 5 hours / 7 days, shown as %; never enforced |

## How a turn runs on `claude-agent-sdk`

- Each chat's Claude Code session id is stored with its conversation (`sessions.agent_session`, unique), so the next
  message resumes the same session, after a restart too. A chat's messages run one after another; different chats
  run in parallel up to `CLAUDE_AGENT_MAX_CONCURRENT`.
- When the conversation starts over (`/reset`, an hour of quiet, `SESSION_MAX_TOKENS`, linking or unlinking an
  account), Claude Code's copy is deleted and a new session starts from the summary and recap. Copies nobody refers to
  any more are cleaned up at start and daily.
- If Claude Code's copy is lost (a moved server, a deleted folder), the turn starts a new session from the recap.
- Errors: a 401 tells the admin to check `ANTHROPIC_API_KEY`; billing, rate limits and overload have their own
  messages; Claude Code retries API errors itself (3 times); a crash before anything was said or done is retried once,
  then the fallback runs. A turn past `FRIDAY_AI_TIMEOUT_SECONDS` is stopped. Logs never show the API key.
- On `systemctl stop`/`restart` Friday waits for running turns (up to 80 s), then stops Claude Code. The unit gives it
  90 seconds (`TimeoutStopSec=90`); after that systemd stops every process of the service, Claude Code included, so none
  is left running. You can switch providers (and update the memory cap drop-in) with
  `sudo /opt/friday/app/scripts/linux-service.sh ai-provider claude-agent-sdk anthropic-api`.

## Troubleshooting

- `Claude provider problem: ANTHROPIC_API_KEY is missing` — set it in `.env`; Claude Code uses nothing else.
- `Claude Code authenticated with "…", not ANTHROPIC_API_KEY; refusing to run.` — something gave Claude Code another
  credential. Nothing in Friday does; check `CLAUDE_AGENT_DIR` points inside `data/` and isn't a copied `~/.claude`.
- Every turn falls back with `spawn … ENOENT` — the platform's Claude Code binary is missing: rerun
  `linux-service.sh update` (it runs `npm ci`), or set `CLAUDE_AGENT_EXECUTABLE`.
- Friday restarts or the server slows during turns — the memory cap is too low or the server is short of memory: roll
  back (above).

## Known limitations of `claude-agent-sdk`

- Same cost as the API, or slightly more: Claude Code adds its own short system text, and its prompt can't share one
  cache across chats the way the Messages API path does (each chat's cache is still kept for an hour).
- Only the requests of Claude Code's main loop are recorded in `/usage`, the alerts and the dashboard. Its auxiliary
  model calls (the small model behind WebSearch and WebFetch, conversation compaction and the like) aren't, so spend on
  this provider reads somewhat low. The SDK reports them only inside `modelUsage`, a running total per Claude Code
  session that carries over when a session is resumed, so it can't be split per turn without keeping each session's
  last totals.
- Friday's own history of a Claude Code turn keeps the text people saw, not every tool step in between; a recap after
  a lost session therefore has less detail than Claude Code's own copy had.
- `data/claude-agent/` isn't in the daily backup; a restored server continues each chat from the recap and summary.
- About 400 MB more on disk for the Claude Code binary, and 250–300 MB of memory per running turn.
