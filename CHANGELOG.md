# Changelog

## Unreleased

- Send audio and video parts of a message to Vibe as a short note instead of reading them as images. omp 19.8 added these content blocks; the plugin assumed every non-text part was an image and would have sent an audio block to Vibe as one.
- Develop against omp 19.8.4 types.
- Start `vibe-acp` when omp starts on a `mistral-vibe/*` model, so its start-up overlaps the time before the first prompt. Measured on a short prompt, the first turn drops from about 3.5 s to 2.3 to 3.1 s. An unused process stops after 3 minutes.
- Tell Vibe in the host instructions not to try its own file and shell tools and to batch independent calls. Vibe refused its own `read` and `bash` before using omp's tools on most first tool turns (3 of 4 measured turns mentioned a refusal, and 1 of the 4 ended without the right answer); after the change none of 4 mentioned a refusal and all 4 answered correctly. The first-turn time did not change measurably.
- Check the Vibe budget before a prompt in runs without a UI (`omp -p`, RPC) too. It needed a UI session to learn the `mistral` key, so there the reserve margin never applied and omp moved to `mistral/*` only after Vibe itself refused.
- Do not stop a `mistral-vibe` prompt at the reserve margin when the API allowance is spent as well (or the plan has none). The switch to `mistral/*` would only end in a `402`, so Vibe now runs until it refuses by itself.
- Keep a `mistral-vibe` turn running when omp ends a side request. After every side turn (a subagent's completion probe, which omp runs from two minutes into each TUI subagent, `/btw` and the like) omp releases the side session on every provider state of the conversation, and the main session's Vibe host closed on that call too: the main turn failed with "Mistral Vibe turn is gone" and omp fell back to `mistral/*`. A host now closes only for its own session.
- Stop parallel `mistral-vibe` launches from failing with `ENOENT … rename 'config.toml.<pid>.tmp'`. Every launch rewrote the managed `config.toml`, because Vibe stores it in its own layout (one array item per line), and launches in one omp process shared one temp file. The settings are now compared by value, so Vibe's layout and its own `active_model` lines stay, and each write uses its own temp file.
- Show the Vibe and the API budget in one `Mistral` entry of `omp usage` and `/usage`. `mistral-vibe` no longer has a usage report of its own, and the `mistral` report no longer hides the Vibe budget. With `retry.usageAwareFallback` on, set `MISTRAL_USAGE_POOLS=api` to keep a spent Vibe budget from marking the `mistral` credential depleted.
- Give `mistral-vibe` models the context window of the model itself (1M for the built-in four, as on the `mistral/*` rows) instead of a fixed 400k, and matching output limits. When Vibe has written its model catalog, the list, context windows, thinking levels and image support come from it, so models and numbers follow your plan.
- Price `mistral-vibe` models at the API price of the same model instead of free, and compute each step's cost from Vibe's token counts, so the model list, session cost and `/stats` show an equivalent API cost. The prices of Mistral 5 Flash, Mistral 5 Nano and GLM 5.3 Flash are those of their own API rows.

## 0.3.0

- Rename the plugin and repository from `omp-mistral-usage` to `omp-mistral`. Uninstall `omp-mistral-usage` before installing `omp-mistral`; GitHub redirects the old repository URL.
- Add the `mistral-vibe` provider: Vibe's models through Mistral's own `vibe-acp`, billed to the Vibe allowance instead of the API allowance that third-party apps draw on since 2026-12-01. omp's tools reach Vibe through a loopback MCP server, and omp runs every call. Vibe's own tools are off, and its settings live in a separate `VIBE_HOME`, so `~/.vibe/config.toml` is never changed.
- Before each new prompt, compare the Vibe budget with `retry.usageReservePct` and answer with a usage-limit error carrying the reset time, so omp moves to `mistral/*` models and returns after the monthly reset. Vibe's own "out of allowance" error is mapped the same way. The `mistral-vibe/*` → `mistral/*` fallback chains are added as a runtime-only setting, never written to `config.yml` and never over a chain you configured; `OMP_MISTRAL_VIBE_FALLBACK=off` leaves them out.
- Install Vibe in the background with `uv tool install mistral-vibe` when it is missing and uv is present. `OMP_MISTRAL_VIBE=off` turns the provider off; `OMP_MISTRAL_VIBE_AUTO_INSTALL=off` turns off the install.
- With the provider on, `mistral` reports only the API budget and `mistral-vibe` reports the Vibe budget. The status bar shows both while either provider is active.
- Correct the README: since 2026-12-01 omp's `mistral/*` traffic bills the API budget for sign-in keys too.
- Develop against omp 19.4.9 types.

## 0.2.0

- Show the plan and budgets in the status bar while a Mistral model is active, for example `Mistral Pro · Vibe 40% · resets 11d`. omp's own `usage` status segment drops Mistral's monthly windows, so the plugin sets a status entry of its own. It needs no configuration, makes no request without a UI, and queries the billing API at most every five minutes.
- Fix the API budget's pay-as-you-go state. It now follows the subscription's `payg_enabled`; the budget's own flag is documented as meaningful only for Vibe and is false by default for the API budget, which marked pay-as-you-go API overage as exhausted.
- Leave zero-allowance budgets out of the status bar and name the plan the way Mistral's pricing page does (`INDIVIDUAL` is Pro, `EDU` is Education).
- Cover Free, Pro, Team and unknown plan names with spec-shaped tests. Only the Education plan has been verified live.
- Develop against omp 19.0.0 types.

## 0.1.0

- Report the Mistral Vibe Code and API monthly budgets in `omp usage`: amount, percentage, reset time, pay-as-you-go state, and the plan name in the account header.
- Authenticate with the key omp already stores, including the one minted by `omp login mistral` browser sign-in. Requests use a bearer key, never leave `api.mistral.ai`, and refuse redirects.
- Keep usage past the allowance at `warning` when pay-as-you-go is enabled, and `exhausted` otherwise.
- Strip control characters from API text before display.
- `MISTRAL_USAGE_POOLS=vibe|api` limits the report to the budget a key draws from, so an unrelated drained budget cannot mark the key depleted under `retry.usageAwareFallback`.
