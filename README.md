# OpenCode Kiro Auth Plugin

[![npm version](https://img.shields.io/npm/v/@zhafron/opencode-kiro-auth)](https://www.npmjs.com/package/@zhafron/opencode-kiro-auth)
[![npm downloads](https://img.shields.io/npm/dm/@zhafron/opencode-kiro-auth)](https://www.npmjs.com/package/@zhafron/opencode-kiro-auth)
[![license](https://img.shields.io/npm/l/@zhafron/opencode-kiro-auth)](https://www.npmjs.com/package/@zhafron/opencode-kiro-auth)

OpenCode plugin for AWS Kiro (CodeWhisperer) providing access to Claude Sonnet and Haiku
models with substantial trial quotas.

## Features

- **Multiple Auth Methods**: Supports AWS Builder ID (IDC), IAM Identity Center (custom
  Start URL), and Kiro Desktop (CLI-based) authentication.
- **Auto-Sync Kiro CLI**: Automatically imports and synchronizes active sessions from
  your local `kiro-cli` SQLite database.
- **Gradual Context Truncation**: Intelligently prevents error 400 by reducing context
  size dynamically during retries.
- **Intelligent Account Rotation**: Prioritizes multi-account usage based on lowest
  available quota.
- **High-Performance Storage**: Efficient account and usage management using native Bun
  SQLite.
- **Native Thinking Mode**: Streams Kiro's native reasoning to OpenCode's thinking
  block, with the reasoning flags declared on every thinking model, so it renders
  without any model configuration.
- **Kiro Effort Mapping**: Maps OpenCode thinking budgets to Kiro's native effort
  levels automatically, across the full `low`–`max` ladder.
- **Automated Recovery**: Exponential backoff for rate limits and automated token
  refresh.

## Installation

Add the plugin to your `opencode.json` or `opencode.jsonc`:

```json
{
  "plugin": ["@zhafron/opencode-kiro-auth"]
}
```

That is the whole configuration. The plugin registers the `kiro` provider and
advertises every model Kiro exposes, including a `-thinking` companion for each
model that supports reasoning effort. Run `/models` to pick one.

Defining `provider.kiro.models` yourself replaces the plugin's registry entirely.
Only do that to rename or restrict models, and see the reasoning flags below if
any of them are `-thinking` models.

### Thinking Effort Configuration

Every effort-capable Claude model gets a `-thinking` companion, already carrying
the reasoning flags and an effort ladder as variants. Nothing to configure: pick a
`-thinking` model and cycle its variants to change reasoning depth.

Each `-thinking` entry declares two fields that OpenCode needs in order to render
reasoning:

```json
{
  "reasoning": true,
  "interleaved": { "field": "reasoning_content" }
}
```

Both are required. `reasoning` declares the capability, and `interleaved.field`
tells OpenCode that reasoning arrives in the non-standard `reasoning_content`
delta this plugin emits. If either is missing, OpenCode silently drops every
reasoning chunk and no thinking block appears.

If you override `provider.kiro.models` in your own config, you replace the
plugin's registry wholesale — copy both fields onto any `-thinking` model you
define, or reasoning will stop rendering.

Reasoning itself comes from the API: Kiro streams `reasoningContentEvent` on
thinking models, and the plugin forwards each one as a `reasoning_content` delta.
Nothing needs to be enabled for that. Models that instead inline reasoning as
`<thinking>` tags in their answer are still handled, via a fallback scraper.

Variants set `thinkingConfig.thinkingBudget`, which the plugin maps to Kiro's
native `effort` field. Bands are scaled to Kiro's real thinking ceiling
(1024-128000 on opus-4.8/opus-5), so every effort level including `xhigh` is
reachable from a budget alone:

| OpenCode budget | Kiro effort |
| --------------- | ----------- |
| `<= 16384`      | `low`       |
| `<= 32768`      | `medium`    |
| `<= 65536`      | `high`      |
| `<= 98304`      | `xhigh`     |
| `> 98304`       | `max`       |

With the built-in Claude profiles, Opus 4.7/4.8/5/5.5, Sonnet 5/5.5 and Fable
5.2 offer `xhigh`. On the four-level Claude ladders, an `xhigh` budget still
maps to `max`. Fable 5.1 uses a conservative four-level fallback.

GPT 5.6, GPT 6 Luna and GPT 6.2 Astra expose native variants without a
`-thinking` companion. Their built-in profiles send `reasoning.effort` rather
than `output_config.effort`. Astra does not accept `reasoning.effort: none`.

The SDK transport loads Kiro's per-account model catalog in the background.
When it advertises an effort channel and allowed levels, an unavailable effort
maps to the nearest lower allowed level (or the lowest if none is lower).
Requests send `max_tokens` only when the schema permits it, within the advertised
limits. The catalog cache also records prompt-caching support and checkpoint
limits, but does not add cache checkpoints to requests. If discovery fails,
SDK requests use the built-in model profiles. ACP uses the Kiro CLI's model list.

The SDK registry includes Claude Fable 5.1/5.2, GPT 6 Luna, GPT 6.2 Astra,
Amazon Ergo, and Kimi K3. Sonnet 5.5 advertises a 128,000-token output limit by
default. Model availability depends on the Kiro account and region.

Use `~/.config/opencode/kiro.json` for plugin-wide behavior such as auth sync,
account selection, retry limits, and `auto_effort_mapping`. A top-level `effort`
setting is a global override for all supported models, not a per-model setting.

### ACP transport (default)

The default transport is Kiro CLI / ACP. It uses the locally authenticated
`kiro-cli` route and does not import, copy, or refresh credentials through this
plugin's SDK account database. Existing configurations without a `transport`
field therefore use ACP after the plugin is reloaded.

To use the direct CodeWhisperer Streaming SDK compatibility route instead, set
`transport` to `sdk` in `~/.config/opencode/kiro.json` or a project-local
`.opencode/kiro.json` (or set `KIRO_TRANSPORT=sdk` for one process):

```json
{
  "transport": "sdk"
}
```

ACP configuration can be adjusted explicitly when needed:

```json
{
  "transport": "acp",
  "acp_agent": "opencode",
  "acp_mcp_timeout_minutes": 30,
  "acp_model_discovery_timeout_ms": 15000,
  "acp_stall_after_ms": 10000,
  "acp_stall_live": "off"
}
```

In ACP mode the plugin does not register the SDK HTTP interception, SDK
authentication, or `kiro_web_search`; only the ACP provider is active. The
provider is created lazily when OpenCode invokes a model and stopped when the
plugin unloads.

At startup ACP checks the CLI state without copying credentials. It only
advertises models returned by the CLI's runtime discovery. If `kiro-cli` is not
installed, not logged in, returns no models, or discovery exceeds the configured
timeout, no ACP model is selectable. Use `opencode auth login` → **Kiro CLI
Login** (or run `kiro-cli login`) and restart OpenCode after resolving the CLI
state. The login integration stores only a non-secret presence record; `kiro-cli`
continues to own credentials and refresh.

ACP tool permissions are intentionally denied in this phase (`trustAllTools` is
false). Do not use ACP for tool-using workflows until the OpenCode-to-ACP
permission mapping is evaluated. Return to the direct SDK compatibility route by
setting `"transport": "sdk"` and restarting OpenCode.

### Compaction format diagnostics

If OpenCode reports `Compaction summary did not match the required template`,
capture the final compaction status without saving prompt, summary, recent-context,
response, session ID, or raw error text:

```bash
node scripts/observe-compaction-outcome.mjs \
  --session <session-id> \
  --wait-ms 60000 \
  --out ~/.config/opencode/kiro-logs/compaction-observations.jsonl
```

The observer reads only the OpenCode message metadata and writes JSONL with a
terminal status, model ID, token counts, error type/status, and a
`templateMismatch` boolean. The output file is set to mode `0600`. It uses the
default local OpenCode service; provide `--server <url>` only for an explicit
server. The script does not trigger compaction or any model request.

## Setup

1. **Authentication via Kiro CLI (Recommended)**:
   - Perform login directly in your terminal using `kiro-cli login`.
   - The plugin automatically bootstraps a minimal `kiro` placeholder in
     OpenCode's `auth.json` when it detects the Kiro CLI database, then imports
     and synchronizes your active session on startup.
   - For AWS IAM Identity Center (SSO/IDC), the plugin imports both the token and device
     registration (OIDC client credentials) from the `kiro-cli` database.
2. **Direct Authentication**:
   - Run `opencode auth login`.
   - Select `Other`, type `kiro`, and press enter.
   - You'll be prompted for your **IAM Identity Center Start URL** and **IAM Identity
     Center region** (`sso_region`).
     - Leave it blank to sign in with **AWS Builder ID**.
     - Enter your company's Start URL (e.g. `https://your-company.awsapps.com/start`) to
       use **IAM Identity Center (SSO)**.
   - Note: the TUI `/connect` flow currently does **not** run plugin OAuth prompts
     (Start URL / region), so Identity Center logins may fall back to Builder ID unless
     you use `opencode auth login` (or preconfigure defaults in
     `~/.config/opencode/kiro.json`).
   - For **IAM Identity Center**, you may also need a **profile ARN** (`profileArn`).
     - If `kiro-cli` is installed and you've selected a profile once
       (`kiro-cli profile`), the plugin auto-detects it.
     - Otherwise, set `idc_profile_arn` in `~/.config/opencode/kiro.json`.
   - A browser window will open directly to AWS' verification URL (no local auth
     server). If it doesn't, copy/paste the URL and enter the code printed by OpenCode.
   - You can also pre-configure defaults in `~/.config/opencode/kiro.json` via
     `idc_start_url` and `idc_region`.
3. Configuration will be automatically managed at `~/.config/opencode/kiro.db`.

## Local plugin development

The simplest way to test local changes is to point OpenCode directly at your local repo
path in `opencode.json` or `opencode.jsonc`:

```json
{
  "plugin": ["/path/to/opencode-kiro-auth"]
}
```

Then build and restart OpenCode to pick up changes:

```bash
npm run build
```

## Troubleshooting

### Error: Status: 403 (AccessDeniedException / User is not authorized)

If you're using **IAM Identity Center** (a custom Start URL), the Q Developer /
CodeWhisperer APIs typically require a **profile ARN**.

This plugin reads the active profile ARN from your local `kiro-cli` database
(`state.key = api.codewhisperer.profile`) and sends it as `profileArn`.

Fix:

1. Run `kiro-cli profile` and select a profile (e.g. `QDevProfile-us-east-1`).
2. Retry `opencode auth login` (or restart OpenCode so it re-syncs).

### Error: No accounts

This happens when the plugin has no records in `~/.config/opencode/kiro.db`.

1. Ensure `kiro-cli login` succeeds.
2. Ensure `auto_sync_kiro_cli` is `true` in `~/.config/opencode/kiro.json`.
3. Retry the request; the plugin will attempt a Kiro CLI sync when it detects zero
   accounts.

### Note: `/connect` vs `opencode auth login`

If you need to enter provider-specific values for an OAuth login (like IAM Identity
Center Start URL / region), use `opencode auth login`. The current TUI `/connect` flow
may not display plugin OAuth prompts, so it can’t collect those inputs.

Note for IDC/SSO (ODIC): the plugin may temporarily create an account with a placeholder
email if it cannot fetch the real email during sync (e.g. offline).
It will replace it with the real email once usage/email lookup succeeds.

### Kiro CLI (Google/GitHub OAuth) users: plugin sync does not start

If you authenticated via `kiro-cli login` using Google or GitHub OAuth (not AWS Builder
ID or IAM Identity Center), OpenCode still needs a stored `kiro` auth entry before it
will call the plugin loader.

The plugin now creates that minimal placeholder automatically when it detects the local
Kiro CLI database. Restart OpenCode after `kiro-cli login`; the loader should then run
and sync your actual tokens into `kiro.db`. The placeholder values are not used for API
calls.

If bootstrap is skipped because `auth.json` is malformed, fix the JSON first. The plugin
will not overwrite malformed auth files because they may contain other provider
credentials.

**Important:** Ensure `auto_sync_kiro_cli` is `true` in `~/.config/opencode/kiro.json`
and that `kiro-cli login` succeeds.

The plugin supports extensive configuration options.
Edit `~/.config/opencode/kiro.json`. On startup the plugin creates the file with
defaults or adds missing settings introduced by newer versions. It preserves
existing values and unknown keys. Invalid JSON is logged and left untouched.

```json
{
  "auto_sync_kiro_cli": true,
  "account_selection_strategy": "lowest-usage",
  "default_region": "us-east-1",
  "idc_start_url": "https://your-company.awsapps.com/start",
  "idc_region": "us-east-1",
  "rate_limit_retry_delay_ms": 5000,
  "rate_limit_max_retries": 3,
  "max_request_iterations": 20,
  "request_timeout_ms": 300000,
  "stream_idle_timeout_ms": 120000,
  "max_payload_bytes": 5000000,
  "token_expiry_buffer_ms": 120000,
  "usage_sync_max_retries": 3,
  "usage_tracking_enabled": true,
  "show_usage_in_model_name": true,
  "trace": false,
  "auto_effort_mapping": true,
  "enable_log_api_request": false
}
```

### Configuration Options

- `auto_sync_kiro_cli`: Automatically sync sessions from Kiro CLI (default: `true`).
- `account_selection_strategy`: Account rotation strategy (`sticky`, `round-robin`,
  `lowest-usage`).
- `default_region`: Region used when an account does not name one. Only `us-east-1` and `eu-central-1` host Kiro; any other value is replaced by `us-east-1` and the substitution is logged. This is separate from `idc_region`, which accepts any AWS region.
- `idc_start_url`: Default IAM Identity Center Start URL (e.g.
  `https://your-company.awsapps.com/start`). Leave unset/blank to default to AWS Builder
  ID.
- `idc_region`: IAM Identity Center (SSO OIDC) region (`sso_region`). Defaults to
  `us-east-1`.
- `rate_limit_retry_delay_ms`: Delay between rate limit retries (1000-60000ms).
- `rate_limit_max_retries`: Maximum retry attempts for rate limits (0-10).
- `max_request_iterations`: Maximum loop iterations to prevent hangs (10-1000).
- `request_timeout_ms`: How long Kiro may take to start answering, in milliseconds (30000-600000, default 300000). Not a limit on a stream that is already running.
- `stream_idle_timeout_ms`: Longest silence allowed between two events of a streaming answer (0-600000, default 120000; `0` turns it off). A stall before any output is retried; after output it ends with an error.
- `max_payload_bytes`: Request size above which the plugin hands the conversation back to OpenCode to compact, then trims it itself if still too large (default 5000000).
- `token_expiry_buffer_ms`: Token refresh buffer time (30000-300000ms).
- `usage_sync_max_retries`: Retry attempts for usage sync (0-5).
- `usage_tracking_enabled`: Enable SDK usage sync and usage snapshots (default: `true`).
- `show_usage_in_model_name`: Show the first account's known quota percentage
  next to SDK model names (default: `true`). Model IDs stay the same.
- `trace`: Log SDK credit metering, request timings and payload sizes
  (`[CREDITS]`, `[TIMING]`, `[PAYLOAD]`; default: `false`). Does not log request bodies.
- `auto_effort_mapping`: Automatically map OpenCode thinking budgets to Kiro effort
  levels for supported models (default: `true`).
- `enable_log_api_request`: Enable detailed API request logging. Request logs
  include the resolved `additionalModelRequestFields`, so this is how you confirm
  which effort level actually went out on the wire.

## Usage snapshot for the OpenChamber panel

With `transport: "sdk"` and `usage_tracking_enabled: true`, the plugin
atomically writes `kiro-usage.json` beside `kiro.json`. The
[OpenChamber panel](https://github.com/Servoy/openchamber-panel) can read it
to show the account pool's plan, included quota, overage billing and reset
dates, as well as per-account and per-session credits metered by Kiro.
When multiple healthy accounts are available, the plugin prefers accounts
that aren't known to have started paying for overage.

The snapshot lists up to 50 recent sessions; account totals cover the last
seven days even when there are more sessions. Token totals and tool-call
counts come from OpenCode's own database, opened read-only. Those fields
are omitted if the database is unavailable. The snapshot contains account
email addresses but no credentials, prompts, or tool arguments/results.

## Storage

**Linux/macOS:**

- SQLite Database: `~/.config/opencode/kiro.db`
- Plugin Config: `~/.config/opencode/kiro.json`

**Windows:**

- SQLite Database: `%APPDATA%\opencode\kiro.db`
- Plugin Config: `%APPDATA%\opencode\kiro.json`

## Acknowledgements

Special thanks to [AIClient-2-API](https://github.com/justlovemaki/AIClient-2-API) for
providing the foundational Kiro authentication logic and request patterns.

## Disclaimer

This plugin is provided strictly for learning and educational purposes.
It is an independent implementation and is not affiliated with, endorsed by, or
supported by Amazon Web Services (AWS) or Anthropic.
Use of this plugin is at your own risk.

Feel free to open a PR to optimize this plugin further.
