# `bot.template.json`: notes

`bot.template.json` is a reference for a Pots bot's `~/.pots/bots/<bot-id>/bot.json`. JSON cannot hold comments, so
the explanations are here. The template uses only keys checked against the Pots source (`pi-durable-bot` 0.9.1,
which was npm `latest` and GitHub `main` on 2026-12-07).

## How to use it

Do **not** copy it into a bot folder before `pots init`. `pots init` / `pots bot new` refuse to create a bot whose
folder already has a `bot.json`, and the bot writes its own Slack channel entry when it connects Slack. The order is:

1. `pots init` creates `~/.pots/bots/<bot-id>/bot.json` with `name`, `model`, `thinking`, `judge` and one
   `terminal` channel. The folder name is the bot id.
2. In `pots chat`, say "join our Slack". The bot follows its `slack-channel` skill: it creates its own Slack app,
   writes `~/.pots/secrets/slack-<bot-id>.env` and adds the `slack` channel entry.
3. Merge this template into that `bot.json` by hand: `thinking`, `judge`, both `wakeFrom` lists and
   `settings.maxChildren`. Replace every `${...}` placeholder. Pots applies edits within seconds. If the file is
   invalid, Pots writes the reason to `bot.json.error` next to it and keeps using the old definition.

## Placeholders

| Placeholder | Value |
|---|---|
| `${BOT_NAME}` | The bot's display name, for example `Juno`. |
| `${BOT_ID}` | The bot's folder name under `~/.pots/bots/` (lowercase letters, digits, `_`, `-`). |
| `${OWNER_TERMINAL_USER}` | The OS user name of the account that runs `pots chat`, lowercased, with every character outside `[A-Za-z0-9_-]` replaced by `-` (Pots' `terminalPerson()`). |
| `${OWNER_SLACK_USER_ID}` | The owner's Slack member ID, such as `U0123ABCD` (Slack profile, "Copy member ID"). The message log also shows it as `slack:@U...`. |

## Keys

| Key | Value here | Verified in Pots 0.9.1 |
|---|---|---|
| `name` | `${BOT_NAME}` | Required, non-empty (`src/bot/definition.ts`). |
| `model` | `subq/subq-savant-1.4` | Must match `provider/modelId`. Any model pi's model layer knows: `~/.pi/agent/models.json`, `auth.json`, or a provider from an extension listed in `~/.pots/settings.json`. Default `openai/gpt-6.2-sol`. |
| `thinking` | `low` | One of `off`, `minimal`, `low`, `medium` (default), `high`, `xhigh`, `max`. |
| `judge` | `off` | `off` (default: every message wakes the bot and the agent decides), `main`, or a classifier `provider/modelId`. |
| `channels[]` | `terminal`, `slack` | Each entry needs `id` (`^[a-z0-9][a-z0-9-]*$`, unique) and `type`. Other keys go to the adapter. |
| `channels[].wakeFrom` | the owner only | A list of addresses. Each one must start with `<channel id>:`, or the file is rejected. A listed person wakes the bot anywhere on that channel. A listed place lets everyone there wake it. Events from anyone else are logged as `unlisted`, without their text, and reach no judge and no wake. Without `wakeFrom`, everyone can wake the bot. |
| `channels[slack].secrets` | `~/.pots/secrets/slack-${BOT_ID}.env` | Required for `type: "slack"`. An env file with `SLACK_APP_TOKEN` (xapp-, Socket Mode) and `SLACK_BOT_TOKEN` (xoxb-). `~/` is expanded. The file name follows the `slack-channel` skill. |
| `settings.maxChildren` | `8` | How many children may work at once (default 50). At the cap, the `task` tool refuses and lists them, and a `--child` routine run fails. |

These keys are also valid but not set here: `screen`, `vnc`, `outage`, `settings.debounceMs`,
`settings.debounceMaxMs`, `settings.judgeThreshold`, `settings.judgeContextMessages`, `settings.compaction`,
`settings.autoMemory`, `settings.memoryExtraction` and `settings.memoryTidy`. `childModel` and `childThinking`
are retired; Pots ignores them and logs a warning.

Addresses: Slack uses `slack:@<user ID>` for people, `slack:#<channel ID>` for places and
`slack:#<channel ID>/<ts>` for messages. The terminal uses `terminal:@<os-user>`. Pots does not apply `wakeFrom` to
`pots wake` or routines; those are the bot's own timers. So `snap-triage` wakes still arrive while `wakeFrom` is
owner-only.

## Model choice: `subq/subq-savant-1.4` at `low`, not `subq-router/auto`

The rule was: use `subq-router/auto` if Pots loads Pi packages, otherwise `subq/subq-savant-1.4` at low effort.
Reading the source gives this:

* **Pots does load some pi extensions.** It loads only the ones listed under `"extensions"` in
  `~/.pots/settings.json`, as paths relative to `~/.pots` or as package sources. It never loads the extensions that
  pi itself has installed. It keeps only their model providers, plus virtual models in 0.9.1
  (`src/agent/models.ts`, `loadExtensionProviders`). Their tools, commands and event handlers are not used.
* **But a virtual model's `route()` cannot run there.** pi 1.8.0, which Pots 0.9.1 pins, wraps every extension
  virtual model as `route: (request) => model.route(request, runtime.createContext())`. Pots builds that runtime
  with `DefaultResourceLoader` and never binds an extension runner. In an unbound runtime `createContext` is the
  stub that throws `Extension runtime not initialized`. So `subq-router/auto` would show up in the catalog, but every
  request routed through it would throw. Pots retries a failing model with backoff (2 s, 4 s ... 256 s, then every
  5 minutes), so the bot would hang rather than fail fast.
* The router registers itself with `pi.registerVirtualModel` and calls `ctx.ui.setStatus` inside `route()`
  (`packages/subq-harness/src/router/register.ts`). Its `pi.on(...)` failure bookkeeping would never run inside
  Pots either.

This was concluded from reading the code, not by running it. It was not executed, because Pots must not be installed
on the dev machine. To check it on a Pots machine, use a throwaway bot. Point `"extensions"` at the harness extension
that registers `subq-router` (today the `packages/subq-harness` package; its `package.json` `pi.extensions` lists
the entry):

```sh
# ~/.pots/settings.json: { "extensions": ["<harness-repo>/packages/subq-harness"] }
pots login --list                      # subq-router/auto should be listed
pots bot new router-probe --model subq-router/auto --about "router probe"
pots chat --bot router-probe -m "hi" --timeout 60
```

If it answers, switch the main bot to `"model": "subq-router/auto"` and keep `subq/subq-savant-1.4` as the fallback.
If it hangs, or `pots status` shows `Extension runtime not initialized`, keep the fallback. Then remove the probe bot
and the extension entry.

`subq/subq-savant-1.4` must exist in `~/.pi/agent/models.json` on the Pots machine under a `subq` provider, with its
own Pots-only SubQ API key. It is a reasoning model, so `thinking: "low"` maps to a low reasoning effort.

## What was not verified

* Live behaviour of any of this. Pots was not installed or run here.
* That Slack's member ID format always matches `[A-Z0-9]+`. The adapter's address parser requires it.
* Google Chat. Pots 0.9.1 has no Google Chat adapter. Its adapters are Slack, Discord, Telegram, Feishu/Lark,
  WeChat, Teams (preview), WhatsApp (preview) and terminal.
