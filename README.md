# pi-ask

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![Pi extension](https://img.shields.io/badge/pi-extension-8A2BE2)

A [Pi](https://github.com/earendil-works/pi) extension that lets the agent (and you) ask a
**different** model a single-turn question, without giving it the current conversation or any tools.

It registers two things:

- the `ask_other_model` tool, which the agent can call on its own (second opinion, review, vision
  analysis, specialized capability);
- the `/ask` slash command, which you can use interactively, with a model picker, model-name
  autocomplete, and image attachment.

The target model only sees what you pass in `system_prompt` / `user_prompt` (plus images). It has no
conversation history and no tool access.

## Install

As a Pi package (from git):

```bash
pi install git:github.com/yang-dongxu/pi-ask
```

Or copy/symlink the directory into Pi's global extension directory (a directory with `index.ts` is
auto-discovered):

```bash
ln -s "$PWD" ~/.pi/agent/extensions/ask-other-model
```

Then start Pi (or run `/reload`). No `npm install` is needed: the extension only imports packages
that Pi already provides (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`,
`@earendil-works/pi-tui`, `typebox`), declared as `peerDependencies`.

### Update / uninstall

```bash
pi update git:github.com/yang-dongxu/pi-ask   # update this package only
pi update --extensions                        # update every installed package
pi remove git:github.com/yang-dongxu/pi-ask   # remove the package and its settings entry
```

## Use it from chat: `/ask`

```
/ask                                           Interactive picker (model → effort → prompt)
/ask <model>[:<effort>] <prompt>               Ask a model and inject the answer into context
/ask -n <model>[:<effort>] <prompt>            Ask a model WITHOUT injecting into context
/ask -i <img1> [-i <img2>] <model> <prompt>    Attach one or more local images
/ask -I <model> <prompt>                       Attach the latest image(s) from the current session
/ask -m <model> -e <effort> -s "<sys>" <prompt>
```

Flags:

| Flag | Meaning |
| --- | --- |
| `-n`, `--no-context` | Show the answer in chat only; do not add it to the LLM context |
| `-m`, `--model` | Target model (`provider/id` or a unique id) |
| `-e`, `--effort` | Reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `-s`, `--system` | System prompt (quote it if it contains spaces) |
| `-i`, `--image <path>` | Attach an image file or data URI (repeatable; jpg/png/gif/webp/bmp) |
| `-I`, `--session-images` | Attach the latest session image(s) (or `--session-images=all`) |
| `--` | End flags; treat the remaining text as the prompt verbatim |

You can also reference images inline with `@path/to/image.png`, or paste them with Ctrl+V.

The answer renders as a card in the TUI with live progress (connecting / thinking / responding),
timing, thinking-character count, and token usage. Long answers are truncated for display; the full
text is written to a temp file and the path is shown in the card.

## Use it from the agent: `ask_other_model`

| Parameter | Type | Notes |
| --- | --- | --- |
| `model` | string, required | `provider/model-id` or a unique model id; an optional `:effort` suffix is accepted |
| `user_prompt` | string, required | The prompt. Include all needed background — the target model cannot see this conversation |
| `system_prompt` | string | Optional system prompt |
| `effort` | enum | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`; ignored by models without reasoning |
| `images` | string[] | Local image paths (relative to cwd, absolute, `~/...`) or `data:image/...;base64,...` URIs |
| `include_session_images` | `"latest"` \| `"all"` | Forward images already present in the current session |

Returns only the model's final text response, truncated to 50 KB / 2000 lines if longer.

While the tool is enabled, the extension injects a section into the system prompt listing the models
that are actually available in your Pi configuration, so the agent can pick a valid target.

## How it works

| File | Responsibility |
| --- | --- |
| `index.ts` | Extension entry: registers the tool, the `/ask` command, message/entry renderers, and the system-prompt section |
| `parse.ts` | `/ask` argument tokenizer/parser and argument autocompletion (models, flags, image paths) |
| `runner.ts` | Model resolution, effort resolution, single-turn streaming call, and the available-model summary |
| `images.ts` | Image resolution (paths, data URIs, session images), MIME sniffing, size handling, and summaries |
| `render.ts` | TUI rendering: tool call/result views, the `/ask` card, and the live progress UI |

Model selection uses Pi's model registry, so only models with configured authentication are offered.
If scoped models are active, those are preferred; otherwise providers with configured thinking levels
come first. When images are attached, the interactive picker only lists vision-capable models.

## Requirements

Developed and tested with Pi 1.8.0. The extension uses only Pi-provided packages, so there is nothing
else to install.

## Notes

- Extensions run with your full system permissions. Read the source before installing.
- The extension makes no network calls of its own; requests go through Pi's configured providers.

## License

[MIT](./LICENSE)
