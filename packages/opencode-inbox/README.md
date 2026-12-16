# @devpad/opencode-inbox

An [opencode](https://opencode.ai) plugin that connects an opencode instance
to the [devpad](https://devpad.tools) inbox: it tells the agent when upstream
work is unblocking local tasks, and gives it a `/upstream` command for filing
issues back into the dependency repos.

One package, two plugin parts (one `plugins` entry loads both):

- **Server part** (`@devpad/opencode-inbox`, runs in the opencode server):
  registers the `/upstream` slash command. `/upstream <owner/name> <summary>`
  expands into a prompt that walks the agent through writing a concise issue
  body, filing it with the MCP tool `devpad_upstream_file` (or
  `devpad upstream file` from the shell), and handling every typed outcome:
  `duplicates` (attach to an existing issue, or `--force-new`),
  `repo_not_installed` (show the install URL and stop), `filed_unlinked`
  (retry — idempotent), and `--until released` for library dependencies whose
  mirror completes at the next GitHub release.
- **TUI part** (`@devpad/opencode-inbox/tui`, runs in each terminal UI):
  watches the devpad inbox daemon's state file, matches items to the TUI's
  directory or one of its repo's worktrees, and toasts once per item across
  all open TUIs — `devpad: f0rbit/ui#23 unblocked — /inbox to start`. The
  `/inbox` slash command opens a pick list; **accept** queues an issue-context
  prompt into the current session (`delivery: "queue"`, so it runs when the
  session goes idle) and acks through the CLI; **dismiss** acks through the
  CLI too.

## Requirements

- opencode **2.2 or later** (V2 client/server architecture).
- The **devpad CLI daemon** running on this machine — the plugin reads the
  state file the daemon writes and acks through the CLI:

  ```sh
  bun install -g @devpad/cli
  devpad inbox install
  ```

  `devpad inbox install` writes the machine config
  (`~/.config/devpad/inbox.json`) that tells the plugin (and the daemon)
  where your repos live locally, and starts the launchd daemon that polls
  devpad. Without the daemon the plugin stays silent.

## Installation

Add the package to `plugins` in `opencode.json(c)` — global config covers
every project:

```jsonc
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": ["@devpad/opencode-inbox@^0.1.0"],
}
```

opencode installs the package automatically on startup. A range (`^0.1.0`)
tracks new releases; pin an exact version to opt out.

## How delivery works

- The daemon's state file (`$XDG_STATE_HOME/devpad/inbox.json`, else
  `~/.local/state/devpad/inbox.json`) is the only thing the plugin reads.
  Its schema is versioned in `@devpad/schema/inbox` and bundled here — there
  is no mirrored shape.
- An item matches the TUI when its repo resolves (via the machine config's
  `repo_roots` / `repo_overrides`) to the TUI's directory, a directory under
  it, or one of the repo's git worktrees (`git rev-parse --git-common-dir`).
- Toasts fire once per item key: a durable, cross-TUI-synced store
  remembers what was already announced.
- On accept, the prompt carries the item's issue context — repo#N, URL,
  kind, the task it unblocks — and tells the agent to fetch the issue body
  itself with `gh` or the devpad API. Untrusted issue text is never inlined:
  the title appears only inside a quoted fence. Accepting is always a human
  action.
- The plugin writes to devpad **only through CLI verbs**
  (`devpad inbox accept|dismiss <key>`). It makes no direct API calls, holds
  no keys, and never writes the state file.
- Accepted items with no open session in this location are parked in the
  plugin's storage and delivered when a session is next opened here; the
  deterministic `msg_devpad_*` prompt id makes redelivery idempotent, so two
  TUIs racing to deliver the same key cannot double-queue it.

## Package layout

```
src/index.ts    server part: /upstream via ctx.command.transform
src/upstream.ts the /upstream expansion (pure)
src/tui.ts      TUI part: watch, match, toast, /inbox, accept, deliver
src/state.ts    pure: parsing, matching, dedupe, prompt building
src/paths.ts    state/config file resolution (mirrors the CLI's)
```
