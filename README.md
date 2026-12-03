# grokbot-webhook

[![CI](https://github.com/raunakgurud09/grokbot-webhook-skill/actions/workflows/ci.yml/badge.svg)](https://github.com/raunakgurud09/grokbot-webhook-skill/actions/workflows/ci.yml)

An agent skill that lets Claude Code (or any agent that can run shell commands) hand public X (Twitter) lookups to the Grok Bot desktop app on your machine.

The agent POSTs a task to a webhook-triggered Grok Bot routine. Grok Bot does the search, then runs a local command that writes the answer to a file, and the agent picks it up.

Scope is public X content only: posts, threads, public accounts and search. It does not read bookmarks, DMs or your Following timeline.

## Requirements

- macOS with the Grok Bot desktop app installed and signed in. Your own X account does not need to be connected.
- Node.js 22.18 or higher (`node --version`). The script is TypeScript that Node runs directly, with no build step and no npm packages.

## Install

As a Claude Code plugin:

```
/plugin marketplace add raunakgurud09/grokbot-webhook-skill
/plugin install grokbot-webhook@grokbot-webhook
```

Or for any agent, with the `skills` CLI:

```bash
npx skills add raunakgurud09/grokbot-webhook-skill -g
```

Or from a local clone, as a personal Claude Code skill:

```bash
ln -s "$PWD/skills/grokbot-webhook" ~/.claude/skills/grokbot-webhook
```

## Set up

Ask your agent: `use the grokbot-webhook skill to walk me through first-time setup`. It takes you through the steps below. You can also do them by hand; `grokbot` here stands for `node <path-to>/skills/grokbot-webhook/scripts/grokbot.ts`.

1. Run `grokbot instructions` and copy the output.
2. In Grok Bot, create a routine with **Webhook** as the trigger and paste that text as its instructions. Save it. The routine page shows a webhook URL and an auth line like `Authorization: Bearer xxx`.
3. Run `grokbot setup` in your own terminal. Paste the URL, then the whole auth line (input is hidden). Never paste the key into an agent chat.
4. Test it:

   ```bash
   RID=$(grokbot send --task "Reply with one word: pong")
   grokbot wait "$RID"
   ```

   The first time, Grok Bot asks permission to run the reply command; allow it. `pong` means it works.

The URL and key are stored in `~/.grokbot-webhook/config.json`, readable only by your user.

## Use

Ask in plain language:

- "Ask Grok Bot what people on X said about Claude Code skills this week."
- "Have Grok Bot pull the latest 20 posts from @handle into posts.jsonl."

## Commands

| Command | What it does |
|---|---|
| `setup` | Save the webhook URL and auth line |
| `instructions` | Print the text to paste into the Grok Bot routine |
| `send --task <t> [--context <c>]` | POST a task, print its request ID |
| `wait <id> [--timeout <seconds>]` | Block until the answer arrives (default 540 seconds) |
| `reply <id>` | Used by Grok Bot: save the answer read from stdin |
| `status` | Show config state and outstanding requests |

Set `GROKBOT_HOME` to keep state somewhere other than `~/.grokbot-webhook`.

## Troubleshooting

- **HTTP 401 or 403:** the key or header name is wrong. Run `setup` again.
- **`wait` timed out:** check whether the routine is running in Grok Bot or stuck on a permission prompt, then run `wait` again with the same ID. Do not send the task again; that repeats the work and spends credits twice.
- **No answer ever arrives:** your computer must be on with Grok Bot running for the whole task.

## Development

```bash
npm install
npm run check   # typecheck, then the end-to-end tests against a local mock webhook
```

Layout:

```
.claude-plugin/            Claude Code plugin and marketplace manifests
skills/grokbot-webhook/
  SKILL.md                 What the agent reads
  scripts/grokbot.ts       The CLI
tests/grokbot.test.ts      End-to-end tests
```

## Uninstall

Remove the skill or plugin, delete `~/.grokbot-webhook`, and delete the routine in Grok Bot.

## Credit

An English TypeScript rewrite of [Eriice/grokbot-webhook-skill](https://github.com/Eriice/grokbot-webhook-skill), which designed the webhook-and-reply flow.

## License

[MIT](LICENSE)
