# omp-mistral

Mistral for [omp](https://github.com/can1357/oh-my-pi), formerly `omp-mistral-usage`. It shows your monthly **Vibe Code** and **API** budgets in `omp usage` and `/usage`, plus a one-line entry in the status bar while a Mistral model is active. It shows the plan, reset time and pay-as-you-go state and does not depend on a particular plan. It has been verified live on the Education and Pro plans (see [Compatibility](#compatibility)).

```
Mistral — 1 account
  ● account 1 · plan: EDU
      ● Vibe monthly budget  ██████░░░░░░░░░░░░░░░░░░░░░░  $34.32 / $150.00 · 22.9% used · resets in 12d19h
        Monthly budget: 150 USD · Pay-as-you-go overage: disabled
      ● API monthly budget   ░░░░░░░░░░░░░░░░░░░░░░░░░░░░  $0.00 / $15.00 · 0.0% used · resets in 12d19h
        Monthly budget: 15 USD · Pay-as-you-go overage: disabled
```

It also adds a **`mistral-vibe`** provider. Since 2026-12-01 Mistral bills every third-party app, omp included, to the API allowance. The `mistral-vibe/*` models run through Mistral's own Vibe agent (`vibe-acp`) and so use your **Vibe allowance**. When that runs low, omp can switch to `mistral/*` API models on its own and come back after the monthly reset (see [Use your Vibe allowance](#use-your-vibe-allowance-the-mistral-vibe-provider)).

Status bar, with a Mistral model selected and no configuration:

```
Mistral Education · Vibe 23% · API 0% · resets 11d17h
```

## Install or update

```sh
omp plugin install github:dhkimxx/omp-mistral --force
```

**Coming from `omp-mistral-usage`?** The plugin was renamed in 0.3.0. Remove the old one first, then run the command above. Both register Mistral usage, so keeping both would load it twice:

```sh
omp plugin uninstall omp-mistral-usage
```

This one command installs the plugin on a machine that does not have it and brings an existing install up to the newest `main`. It has no pipes or command substitution, so it does not depend on which shell you use or on `sed`, `sort` or `git`. The only requirement is `omp`.

`omp login mistral` opens a browser sign-in with your Mistral account, so there is no API key to create or paste. The plugin reads whichever key omp already holds, including a `MISTRAL_API_KEY` console key, and stores nothing itself, so updating never touches your login. Only the sign-in key has been tested against the live API.

After installing or updating, restart any running omp session so it loads the new code, and check the version with `omp plugin list`. See [CHANGELOG.md](CHANGELOG.md) for what changed.

- Tested from three states: not installed, an older version (`0.1.0`), and already on the latest.
- `omp plugin upgrade omp-mistral` is not a substitute: with `0.1.0` installed it answered "up to date (0.1.0)" while a newer revision existed.
- Right after a new commit is pushed, the command can still install the previous one for a short while. In a test it caught up within a minute, and on an earlier occasion it took longer. If `omp plugin list` shows the old version, run the command again a little later.
- To pin a release instead, append its tag, for example `#v0.2.0` (see the [tags](https://github.com/dhkimxx/omp-mistral/tags)).
- Over a non-interactive `ssh host '...'`, `omp` may not be on `PATH`. Call it by path, for example `~/.local/bin/omp`.

## Use your Vibe allowance: the `mistral-vibe` provider

Pick one of these models (`/model`, or `omp --model mistral-vibe/mistral-large-4-0`):

| Model | Thinking | Images |
| --- | --- | --- |
| `mistral-vibe/mistral-large-4-0` | low, medium, high | yes |
| `mistral-vibe/zai-glm-5-3` | low, high, max | no |
| `mistral-vibe/zai-glm-5-3-flash` | low, high, max | yes |
| `mistral-vibe/deepseek-v4-1-flash-1017` | low, high, max | yes |

This is the built-in list. Once Vibe has written its model catalog (`model_catalog_cache.json` in its home, the plugin's own or `~/.vibe`), the plugin lists the models of that catalog instead, with the context window, thinking levels and image support Vibe reports for your plan, at the next start. Context windows are the models' own, the same as the `mistral/*` rows of the same models; Vibe still compacts a long session on its own at its threshold (400k tokens for these models).

**Prices.** Vibe bills a monthly allowance, not tokens, so a `mistral-vibe/*` model carries the API price of the same model (per million tokens: Mistral Large 4 $0.68 in / $2.09 out, Mistral Medium $1.50 / $7.50, DeepSeek V4.1 Flash $0.30 / $1.20, Mistral 5 Flash $0.21 / $0.60, Mistral 5 Nano $0.105 / $0.30, GLM 5.3 $1.40 / $4.40, GLM 5.3 Flash $0.15 / $0.50). omp's session cost and `/stats` show that equivalent API cost, not an amount taken from the Vibe allowance; the allowance itself is in `omp usage`. A model without a known price stays unpriced.

### Setup

The plugin does this on its own when omp starts:

- If `vibe-acp` is missing and [uv](https://docs.astral.sh/uv/) is installed, it runs `uv tool install mistral-vibe` in the background and says so. Without uv it tells you to install Vibe. It never installs uv.
- It shows a one-time note about the billing change.

You do one thing yourself: sign in to Vibe once by running `vibe` in a terminal, if you have not already. The plugin uses that sign-in and never sees your Vibe credentials.

### How it works

- **One Vibe session per omp session.** Each omp session drives one `vibe-acp` process over the Agent Client Protocol. omp's system prompt and conversation go to Vibe, and Vibe's own agent loop and system prompt do the work. Requests come from Mistral's client, so they bill the Vibe allowance; nothing marks or spoofs the billing. The plugin introduces itself to `vibe-acp` as `omp-mistral`.
- **omp's tools, run by omp.** Vibe's own file, shell, connector and sub-agent tools are switched off. omp's tools are offered to Vibe as an MCP server on `127.0.0.1` at a random, per-session URL. When Vibe wants a tool, the plugin holds Vibe's permission request open and hands the call to omp, which runs it as usual: approvals, diffs and the UI behave as with any model. The result goes back to Vibe, which pauses its own tool deadlines while it waits, so long-running tools are fine.
- **Your Vibe settings stay yours.** `vibe-acp` runs with its own `VIBE_HOME` in `~/.omp/mistral-vibe/home` with a config the plugin writes. `~/.vibe/config.toml` is never touched, and `VIBE_*` variables from your shell are not passed on. Sign-in carries over without copying secrets. API keys and OIDC tokens live in the OS keyring, which every Vibe home shares. The small `auth_mechanism.json` is copied, and a `~/.vibe/.env` is linked, not copied.
- **Continuity.** A follow-up message continues the same Vibe session. If the conversation changes under it (compaction, editing an earlier message, a branch), the plugin starts a fresh Vibe session and replays the conversation into it. After 10 idle minutes the process stops; the next message restores the session.

What to expect:

- **Latency.** The first message of a session waits for `vibe-acp` to start, about 2.5 to 3.5 seconds on a short prompt. When omp starts on a `mistral-vibe/*` model, the plugin starts `vibe-acp` right away, which saves about 1 second of that wait (an unused one stops after 3 minutes). Vibe also searches for the right tool twice before the first tool call of a session, about a second each on a short prompt and more with omp's full system prompt, so the first tool step takes 10 seconds or more. After that, a turn answers in 1 to 2 seconds, as on `mistral/*`.
- **Vibe's code mode.** Vibe calls tools from small TypeScript programs and sees what those programs return. When a program condenses a tool result, the model may not have seen all of it, so it can need to read a file again.

### Falling back to the API when Vibe runs out

This needs no setup. The plugin adds these fallback chains to omp as a runtime-only setting, the way omp adds chains of its own. Nothing is written to `~/.omp/agent/config.yml`:

```yaml
retry:
  fallbackChains:
    "mistral-vibe/*": ["mistral/*"]                 # same model id on the API
    "mistral-vibe/zai-glm-5-3": ["mistral/glm-5-latest"]
    "mistral-vibe/zai-glm-5-3-flash": ["mistral/glm-5-latest"]
```

A chain you configure for the same key wins, so put your own in `config.yml` to send a Vibe model elsewhere. A chain added while omp runs takes effect at the next start. omp's default `retry.fallbackOn: any` also switches on errors other than usage limits. Set `retry.fallbackOn: usage-limit` to switch only when an allowance runs out.

The switch happens on two signals:

- **Before the allowance is gone.** Before each new prompt, the plugin checks the Vibe budget it last read (at most five minutes old) against omp's reserve margin, `retry.usageReservePct` (10% by default). At or below it, the plugin answers with a usage-limit error, and omp moves to the fallback model with no prompt.
- **When Vibe refuses.** If Vibe reports "You're out of Vibe allowance", omp switches the same way.

Both errors carry the reset date. With the default `retry.fallbackRevertPolicy: cooldown-expiry`, omp tries the Vibe model again after the monthly reset. The budget check needs the `mistral` provider's key, the same one the usage report uses, and also runs without a UI (print mode, RPC). Without that key, only Vibe's own refusal triggers the switch.

When the API allowance is spent too (or the plan has none), the reserve does not stop Vibe: there is nothing to switch to, so Vibe runs until it refuses by itself.

### Turning it off

| Variable | Effect |
| --- | --- |
| `OMP_MISTRAL_VIBE=off` | No `mistral-vibe` provider; usage reports as before |
| `OMP_MISTRAL_VIBE_AUTO_INSTALL=off` | Never run `uv tool install` |
| `OMP_MISTRAL_VIBE_FALLBACK=off` | Add no default fallback chains |
| `OMP_MISTRAL_VIBE_ACP=/path/to/vibe-acp` | Use this binary instead of searching `PATH` and `~/.local/bin` |
| `OMP_MISTRAL_VIBE_DIR=/path` | Keep the Vibe home and markers here instead of `~/.omp/mistral-vibe` |

On a system with no OS keyring, Vibe keeps OIDC tokens in a file inside its home. There, sign in once for the plugin's home with `VIBE_HOME=~/.omp/mistral-vibe/home vibe`.

## Uninstall

```sh
omp plugin uninstall omp-mistral
```

The plugin's Vibe home and markers stay in `~/.omp/mistral-vibe`. Delete that folder too for a clean removal. Vibe itself, installed with `uv tool install mistral-vibe`, stays; remove it with `uv tool uninstall mistral-vibe`.

## What it reports

| Budget | Drawn on by | Reported under |
| --- | --- | --- |
| `Vibe monthly budget` | Mistral's own clients, including `mistral-vibe/*` models | `mistral` |
| `API monthly budget` | every third-party app since 2026-12-01, including omp's `mistral/*` models with either key kind | `mistral` |

Before 2026-12-01 a key from `omp login mistral` drew on the Vibe budget. Since then the billing API counts omp's `mistral/*` traffic against the API budget for both key kinds, which was observed on an Education plan.

- USD budgets show dollars. Any other currency shows a percentage with the currency named in a note.
- Status is `ok` below 80%, `warning` from 80%, and `exhausted` at or past the budget. With pay-as-you-go enabled, usage past the allowance stays `warning` because it is billed rather than stopped.
- A budget of zero means the plan has no allowance of that kind. It is shown as unknown in `omp usage`, not as 0% used, and left out of the status bar.
- The plan name appears next to the account as the API reports it (`FREE`, `INDIVIDUAL`, `EDU`, `TEAM`). The status bar uses the names from Mistral's pricing page: Free, Pro, Education, Team. Text from the API is stripped of control characters and capped before it reaches the terminal.
- Pay-as-you-go comes from the budget itself for Vibe and from the subscription for the API budget, because the API documents the budget's own flag as meaningful only for Vibe.

## When `/usage` says "untouched: Mistral"

omp's `/usage` overview draws a card only for a provider with something used. When every budget is under 0.5% used, it folds the provider into a one-line footnote, `✔ untouched: Mistral`, whatever the plugin reports. That is omp's rule, not a missing report. Press `⏎` for the Details tab, run `omp usage --provider mistral`, or read the status bar entry to see the figures. It was observed on a Pro plan with $0.10 of a $300 Vibe budget used.

## Status bar

omp's built-in `usage` status-line segment only understands 5-hour, daily and weekly windows, plus monthly windows from a hard-coded list of providers (Cursor, OpenCode Go, Alibaba Token Plan). Mistral's monthly budgets are not on that list, so the segment stays empty. This plugin sets its own status entry instead, which omp renders without any setting (`statusLine.showHookStatus` is on by default).

- It appears only while the active model's provider is `mistral` or `mistral-vibe`, and only in the interactive UI. Without a UI (print mode, RPC) it makes no request.
- It refreshes on session start, each turn and agent run, and once a minute for model switches, but asks the billing API at most every five minutes, and every minute while it is failing. `omp usage` has its own cache and request.
- It is hidden when there is no key, the key is rejected, the API is unreachable, the model uses a custom base URL, or the plan has no allowance.
- With a custom status line that lists the `status` segment, omp renders extension status entries there instead of below the bar.

## How it works

It calls `GET /v1/billing/budget` and `GET /v1/billing/subscription` on `https://api.mistral.ai` with `Authorization: Bearer <key>`, the same public billing routes the Mistral Vibe CLI reads. The key is sent only to that origin: redirects are refused, and a custom base URL or API endpoint disables the request.

- Reading the budget needs the `see_org_inference_usage` permission. A `401` or `403` is reported as an authentication error rather than as zero usage.
- The subscription call is optional. If it fails you lose the plan name and the subscription's pay-as-you-go flag, not the budgets.

## Choosing which budgets `mistral` reports

Both budgets appear in one `Mistral` entry in `omp usage` and `/usage`, also with the `mistral-vibe` provider on; that provider has no usage report of its own. The status bar shows both budgets while either provider is active.

`MISTRAL_USAGE_POOLS` narrows the report to one budget:

```sh
export MISTRAL_USAGE_POOLS=api    # what omp's mistral/* models bill since 2026-12-01
export MISTRAL_USAGE_POOLS=vibe
```

Unset, empty, or unrecognised values report both. omp's usage-aware fallback (`retry.usageAwareFallback`, off by default) counts every limit a provider reports, so with it on, a spent Vibe budget also marks the `mistral` credential as depleted; set `MISTRAL_USAGE_POOLS=api` to keep the fallback to `mistral/*` working. The plugin's own switch from `mistral-vibe/*` to `mistral/*` does not depend on it.

## Relation to omp itself

Mistral usage is not built into omp yet. Pull requests that add it ([#19552](https://github.com/can1357/oh-my-pi/pull/19552), [#18993](https://github.com/can1357/oh-my-pi/pull/18993), [#18723](https://github.com/can1357/oh-my-pi/pull/18723), for [#18748](https://github.com/can1357/oh-my-pi/issues/18748)) are open. If one is merged, uninstall this plugin. Both register the same `mistral:vibe:monthly` and `mistral:api:monthly` limit ids.

## Compatibility

Developed against omp 19.8.4 types and run live on omp 19.8.4 and 19.4.10, with Mistral Vibe 3.2.1 and 3.2.2 for the `mistral-vibe` provider. Verified live against Mistral Vibe sign-in keys on an **Education** plan (Vibe $150, API $15) and a **Pro** (`INDIVIDUAL`) plan (Vibe $300, API $30). The Free, Team and Enterprise handling follows Mistral's [OpenAPI spec](https://docs.mistral.ai/openapi.yaml) and is covered by tests that use spec-shaped payloads, not by a live account of those plans. If your plan reports something unexpected, open an issue with the output of `omp usage --provider mistral --json`, with account identifiers removed.

## Development

```sh
npm ci --ignore-scripts
npm rebuild bun --ignore-scripts=false
npm run verify
```

`verify` runs the type check and the Bun tests. Tests never touch the network or a real key: the `mistral-vibe` tests drive a scripted stand-in for `vibe-acp` and a loopback MCP bridge.

## License

[MIT](LICENSE)
