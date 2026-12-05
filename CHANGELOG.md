# Changelog

## [0.1.0] - 2026-12-05

Initial release.

- `ask_other_model` tool for single-turn calls to another configured model, with optional
  `system_prompt`, `effort`, `images`, and `include_session_images`.
- `/ask` command with interactive model/effort picker, argument autocompletion, inline `@path`
  image references, clipboard image support, and `-n` to keep an answer out of context.
- TUI cards for tool calls, tool results, and `/ask` answers, with live progress, timing, thinking
  and usage details, plus a temp file for full output when an answer is truncated.
- System-prompt section listing the models available in the current Pi configuration.
