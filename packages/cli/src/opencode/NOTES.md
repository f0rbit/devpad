# opencode plugin notes

Facts that shaped this plugin. The server and SDK behaviour was probed on opencode 2.2.5; the package
loading rules were read from the 2.6.7 binary and <https://opencode.ai/docs/build/plugins>.

## Loading

- One `plugins` entry loads every part. The server resolves `<name>/server`, else `<name>`; each TUI installs
  the same package itself and resolves `<name>/tui`. Each part default-exports `{ id, setup }`.
- Installs run with lifecycle scripts disabled, into `~/.cache/opencode/packages/<spec>/`, with the package's
  `dependencies` (and non-optional peers). `bin` is linked there but is NOT on the user's `PATH`.
- `@opencode/plugin` is imported with `import type` only, so it stays an optional peer.

## Runtime

- One shared server per machine; TUIs are its clients. A server part runs per location, cannot toast and has
  no idea which session a human is looking at. Delivery therefore lives in the TUI part.
- `session.prompt({ delivery: "queue" })` waits behind the running turn and survives a restart. Retrying with
  the same `msg_*` id returns the original admission, which is what dedupes across TUIs.
- There is no `noReply`; `resume: false` parks an input until the next execution.
- Key on the durable `session.execution.*` events; `session.idle` is ephemeral, and
  `session.execution.started` carries no `location`.
