# Spike 4.1: opencode plugin capabilities for `@devpad/opencode-inbox`

Target: opencode **v2.2.5** (`opencode --version`, installed via bun at
`~/.bun/install/global/node_modules/@opencode/cli`), plugin SDK `@opencode/plugin@2.2.5`.
Docs are V2 (`https://opencode.ai/v2/docs/...`).

Abbreviations used for evidence:

- `PLUGIN` = `~/dev/dotfiles/opencode/plugins/gh-guard/node_modules/@opencode/plugin/dist`
- `CLIENT` = `~/dev/dotfiles/opencode/plugins/gh-guard/node_modules/@opencode/client/dist/promise/generated`
- `SCHEMA` = `~/dev/dotfiles/opencode/plugins/gh-guard/node_modules/@opencode/schema/dist`
- `SANDBOX` = a throwaway `opencode serve --port 4799` with every XDG dir pointed into `/tmp/spike-oc`
  (own DB, own config, own plugins; killed afterwards). The OpenAPI spec was read from it at `/openapi.json`.
  No model was ever called (the one execution test used a nonexistent model and failed locally).

## The one fact that reshapes the design

**V2 is client/server with ONE shared background service per machine.** Every TUI is a client of it
(`opencode service status` → `http://127.0.0.1:49374`). Sessions, plugins, permissions and tool execution
live in the service; the TUI owns only presentation and "which session am I looking at".
(Docs: https://opencode.ai/v2/docs/troubleshooting#check-the-background-service.)

Consequences:

- A **server** plugin is instantiated per _location_ (directory), not per TUI. It has no idea which session a
  human is looking at, and it has **no toast API** (`ctx` keys in SANDBOX probe: `agent aisdk app command credential
event experimental generate integration location mcp model options permission plugin provider reference rpc
session shell skill storage tool vcs websearch worktree` — no `tui`).
- A **TUI** plugin part runs in each terminal UI, knows the focused session (`ui.router.current()`), can toast
  (`ui.toast.show`), and has a full API client (`context.client`).
- One package can ship both parts; one `plugins` entry loads both ("The TUI loads the TUI parts of the plugins
  its server loads", https://opencode.ai/v2/docs/build/plugins#load).

So "the instance" in AD-17 is the **TUI**, and the delivery logic belongs in the package's `./tui` part.

---

## 1. Toast + prompt own session (+ `noReply`); learning the active session id

**Toast: TUI part only.** `PLUGIN/tui/context.d.ts:236-247`:

```ts
export interface ToastOptions {
	title?;
	message: string;
	variant?: "info" | "success" | "warning" | "error";
	duration?;
	/** When this session's family is not open, the title defaults to the session title and the toast offers to open it. */
	sessionID?: string;
}
export interface Toast {
	show(options: ToastOptions): void;
}
```

exposed as `context.ui.toast` (`tui/context.d.ts:417-419`). A server plugin cannot toast: there is no `tui`
namespace on the server ctx (SANDBOX probe above), and while a `tui.toast.show` event type exists
(`CLIENT/types.d.ts:2787`) there is no publish API for it in the client (`CLIENT/client.d.ts`, no `toast`). Toasts
carry no buttons, so "accept" needs a separate affordance (dialog / slash command, see architecture).

**Prompt: yes, from either part.** Server: `ctx.session.prompt(input)` (docs, Sessions section of
https://opencode.ai/v2/docs/build/plugins/server). TUI: `context.client.session.prompt(input)` (`tui/context.d.ts:484`,
`client: OpenCodeClient`). Input shape `CLIENT/types.d.ts:4179-4220`:
`{ sessionID, id?, text, files?, agents?, skills?, metadata?, delivery?: "steer"|"queue", resume?: boolean }`.
Proven in SANDBOX: a plugin-registered command's executor called `ctx.session.prompt` and the item was enqueued
(`session.inbox.enqueued` event captured by the probe).

**`noReply` does not exist in V2.** The equivalents:

| V1 intent                             | V2 call                                                     | Evidence                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Add a prompt but don't run yet        | `session.prompt({ ..., resume: false })`                    | OpenAPI: "Durably admit one session input and schedule agent-loop execution **unless resume is false**." SANDBOX: item stays in `session_inbox`, `session.active` = `{}` |
| Add non-user context, no turn         | `session.synthetic({ ..., resume: false })`                 | same wording on `/api/session/{id}/synthetic`                                                                                                                            |
| Persistent side context, never a turn | `session.instructions.entry.put({ sessionID, key, value })` | docs: "updates or removals are announced at the next step boundary without queuing a message turn"                                                                       |

Caveat: `resume: false` items are **parked, not dropped** — they are delivered with the next execution.

**Deterministic ids give idempotent delivery.** `Session.Message.ID` is `{"type":"string","pattern":"^msg_"}`
(OpenAPI components). SANDBOX: posting `id: "msg_devpadinboxitemB0001"` twice returned the same admission and wrote
one row. Docs (prompt hook section): "Retrying an ID already pending or delivered returns the original admission".
Use `msg_devpad_<sanitised item key>` for per-key dedupe across TUIs, retries and restarts.

**Learning the active session id:**

- TUI part: `context.ui.router.current()` → `{ type: "session", sessionID }` (`tui/context.d.ts:112-122, 423-427`);
  tabs via `context.ui.tabs.list()` (`:441-452`). The owner's `terminal-status/tui.ts:72-86` already does exactly this.
- Server part: no "active" concept. Best it can do is `ctx.session.list({ directory: ctx.location.directory, limit, order })`
  (docs Sessions section) or `session.active()` ("foreground Session drains currently owned by this OpenCode process",
  OpenAPI `session.active`), which means _running_, not _focused_. Not good enough for "the instance's own session".

## 2. Prompting a session owned by another instance

**Works, because there is no per-instance ownership.** All TUIs share one service, and any client can prompt any
session id. SANDBOX: the session was created by one `opencode api` process and prompted by several others; each
admission landed in the same `session_inbox`. Exceptions: a TUI started with `--standalone` has a private server
(its sessions are invisible to others), and `session.interrupt` only acts on "execution owned by this OpenCode
process" (OpenAPI). Per AD-17 the design still never relies on it.

## 3. `session_inbox` / `schedule`: API, queue-until-idle, go/no-go

Schemas from `~/.local/share/opencode/opencode.db` (read-only):
`session_inbox(id, session_id, type, payload, delivery, enqueued_seq, time_created)`;
`schedule(id, session_id, name, action, when, tz, status, next_due_at, ..., check, checks, failures, state)`;
`job(notification_id, id, session_id, child_session_id, kind, title, status, output, error, recovery, ...)`.

**`session_inbox` has a full API, and it is how every prompt is delivered.** Writers: `session.prompt`,
`session.synthetic`, `session.command`, `session.compact`, `session.move`, all taking `delivery`. Readers and editors:
`client.session.inbox.{list,cancel,update}` (`CLIENT/client.d.ts`, `session.inbox`), and in the TUI
`context.data.session.pending.list(sessionID)` (`tui/context.d.ts:45-49`). Events:
`session.inbox.enqueued|delivered|cancelled|delivery.changed`.

**Queue-until-idle comes free with `delivery: "queue"`.** Semantics from the server's own descriptions:

- `steer` (the default): delivered at the next _step boundary_ while a turn is running (compact: "Steers by default:
  it runs at the next step boundary instead of waiting behind queued prompts").
- `queue`: waits behind the current turn. Interrupt docs: "execution resumes pending steering input ... while
  **queued prompts remain parked**". `PATCH inbox/{id}` can flip queue→steer ("Steering wakes session execution").
- SANDBOX: on an idle session a `queue` prompt is delivered immediately (`enqueued` → `execution.started` →
  `inbox.delivered`). The rows are durable in SQLite, so they survive a service restart.

Busy-session ordering was **not** exercised live (it needs a real model turn); the evidence is the API descriptions
above plus the `Idle` marker doc (`SCHEMA/session-message.d.ts:1472-1476`: "every step since the previous marker
belongs to one turn, including prompts steered in while it was busy").

**`schedule` is experimental and the wrong primitive.** `client.experimental.schedule.*`, and every route says
"Experimental: needs `experimental.schedules` in the Session's config and may change without notice". It fires on
time (`when: in|at|every|cron`, plus `if`/`until` checks; `CLIENT/types.d.ts:5443-5500`), not on idle, and it would
require users to enable an experimental flag.

> **Decision: GO on `session_inbox` (through the public `session.prompt({ delivery: "queue", id })` API, never by
> writing the table), and NO-GO on `schedule`.** The plugin's own "pending" list is only for items that have
> no target session yet (for example, the TUI is on the home route). Once accepted, the server inbox owns the queue.

## 4. Idle / busy / finished events and how to subscribe

V2 has no `event` hook (that was V1's `event` key). Subscribe through the event stream:

- Server part: `for await (const e of ctx.event.subscribe({ types: [...], signal }))`. Docs Events section;
  typed `EventContext.subscribe<Type>()`.
- TUI part: `context.data.on(type, handler)` returns an unsubscribe function (`tui/context.d.ts:34`). The owner's
  `terminal-status/tui.ts:13-23` subscribes this way.

Event names (`CLIENT/types.d.ts` `V2Event` union, line 3755; `EventSubscribeInput.types` line 5299):

| Meaning           | Event                                                  | Notes                                                      |
| ----------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| busy              | `session.execution.started`                            | durable; `data.sessionID`                                  |
| finished OK       | `session.execution.succeeded`                          | durable                                                    |
| finished, error   | `session.execution.failed`                             | durable; `data.error`                                      |
| finished, stopped | `session.execution.interrupted`                        | `reason: user\|shutdown\|superseded\|inactivity`           |
| idle              | `session.idle`                                         | **ephemeral** (`SCHEMA/session-status-event.d.ts:150-154`) |
| status change     | `session.status`                                       | ephemeral; `status.type: idle\|retry\|…`                   |
| inbox             | `session.inbox.enqueued` / `.delivered` / `.cancelled` | carry `location`                                           |

Synchronous state without events: TUI `context.data.session.status(id): "idle"|"running"` (`tui/context.d.ts:44`);
server `session.active()`.

SANDBOX gotchas: (a) `session.execution.started` arrived **without** a `location` field while the inbox events had
one, so filter by `sessionID`, not by `event.location`. (b) A drain that fails before the model is resolved
("Model unavailable") logged `Failed to drain Session` but emitted neither `execution.failed` nor `session.idle` in
the probe's window. Treat "finished" as `execution.succeeded|failed|interrupted` and fall back to
`data.session.status()`. Recommendation: key on the durable `session.execution.*` family (the owner's plugin
already relies on it); treat `session.idle` as a hint only.

## 5. Headless build session in a directory

**`opencode run`** (`opencode run --help`):

```
opencode run [--agent build] [--model p/m#v] [--title "..."] [--format json] [--auto] [--session ID] [--file F] "<message>"
  --standalone  private server (don't use: session invisible to the TUI)   --server URL  explicit server
```

- **Directory = cwd.** There is no `--dir` flag. SANDBOX: `cd /tmp/spike-oc/ws && opencode run --agent build
--title cwdtest --format json "hi"` created `ses_…` with `location.directory = /private/tmp/spike-oc/ws`,
  `agent = build`.
- **Blocks** until the turn ends ("Sends a message and prints the reply", https://opencode.ai/v2/docs/cli/commands#run);
  on error it exits promptly. `--format json` emits NDJSON whose events carry `sessionID` (SANDBOX `run.out`:
  `{"type":"error","sessionID":"ses_…",…}`).
- It runs on the **shared background service**, so the session is listed in every TUI and a human can open it and
  answer permission prompts. Without `--auto`, an `ask` permission **stalls** the headless run until someone
  answers it in a TUI.
- The docs mention `--archived`, but 2.2.5's `--help` doesn't list it, so don't depend on it.

**Non-blocking alternative (API):** `opencode api session.create --data '{"location":{"directory":"<wt>"},"agent":"build","title":"…"}'`
then `opencode api session.prompt --param sessionID=<id> --data '{"text":"…","delivery":"queue"}'`. Both proven in
SANDBOX: `prompt` returns once the input is durably admitted. `session.create` also accepts session-scoped
`permissions` (`CLIENT/types.d.ts:4098-4120`), which is a scoped alternative to `--auto`. `opencode serve` + SDK
is unnecessary: the background service already exists.

## 6. Loading an npm-published plugin

`opencode.json(c)` key **`plugins`** (plural; V2):

```jsonc
"plugins": ["-opencode.plan", "@devpad/opencode-inbox@^0.1.0"]
```

(Docs: https://opencode.ai/v2/docs/plugins.) Entries are processed in order. `-id` disables (which is why the owner's
`["-opencode.plan"]` is a removal, not a load), and arrays from global and project configs are **merged**, not
replaced. The forms are a bare name, `name@1.2.0`, a range or `@latest`, git specs, local dirs, and
`{ package, options }`. Pinning works like this:

- a bare `name` stays on the version it first installed;
- `@latest` and ranges auto-update on startup and every 24h, with a reload; if the new version fails to load,
  the old one keeps running;
- an exact version is pinned.

**Install is automatic.** "Server startup loads cached package plugins immediately, installs missing packages in
the background". The cache lives at `~/.cache/opencode/packages/<spec>/` with its own `package.json`,
`package-lock.json` and `node_modules`, so the package's runtime `dependencies` are installed. The CLI equivalent is
`opencode plugin add @devpad/opencode-inbox@^0.1.0`, which writes the global config. The one entry loads the server,
TUI and RPC parts. A **TUI-only** package goes in `cli.json` `plugins` instead.

## 7. Plugin-registered slash commands

**Supported, and proven.** `ctx.command.transform(editor => editor.add({ name, description, execute }))`, where
`execute` receives `{ sessionID, prompt, delivery }` (docs Commands section; `PLUGIN/promise/command.d.ts`).
SANDBOX probe:

1. it registered `spike-upstream`;
2. `GET /api/command` for the location listed it (`{'name': 'spike-upstream', 'description': 'probe command registered by a plugin'}`);
3. `session.command { name: "spike-upstream", text: "owner/repo#1" }` invoked the executor with
   `{"sessionID":"ses_…","delivery":"steer","text":"owner/repo#1"}`;
4. the executor's `ctx.session.prompt` was enqueued.

The TUI builds slash completion from the same location command registry (`data.location.command`,
`tui/context.d.ts:100`), so it appears as `/upstream`. That was not eyeballed in a live TUI. TUI parts can also add
slash commands through `keymap.layer({ commands: [{ slash: { name }, run }] })` (`tui/context.d.ts:339-365`).
Two caveats: the first `GET /api/command` right after load returned `[]` (registration races location activation),
and the command exists only where the plugin is loaded, which is every location when it's configured globally.

> **Decision: GO on plugin-registered commands. Ship no `commands/upstream.md`, and drop the
> `devpad inbox opencode --install` fallback (`packages/cli/src/inbox/opencode.ts` is NOT needed).** Keep the
> template text in the package (`src/upstream.ts`) and have `execute` call `ctx.session.prompt({ sessionID,
text: template + args, delivery })`.

## 8. Runtime: bun or node, and bundling

**Bun.** The SANDBOX probe recorded `{"bun":"1.4.4","node":"26.3.0"}`. `process.versions.node` is Bun's compat
value, and `globalThis.Bun` is present. The CLI is a `bun --compile` binary (stack traces show `/$bunfs/root/chunk-*.js`;
`file` reports a Mach-O executable). TS loads natively: the docs' package example exports `"./src/index.ts"` and
the owner's gh-guard exports `./src/index.ts`. `Plugin.define` is an identity function
(`PLUGIN/promise/plugin.js`: `export function define(plugin) { return plugin; }`).

For `@devpad/opencode-inbox`, ship a **built `dist`** anyway:

- `@devpad/schema/inbox` is a workspace export (`packages/schema/package.json:149`) that isn't published as a
  standalone runtime dep. Bundle it, and its `zod`, the way the CLI does (`packages/cli/package.json:41` uses
  `bun build … --packages=bundle`).
- Use `bun build src/index.ts src/tui.ts --outdir dist --target bun --packages=bundle --external @opencode/plugin --external @opentui/* --external solid-js`.
  Import `@opencode/plugin` types only (`import type`), so nothing from it is needed at runtime. The TUI part
  imports nothing from opentui as long as it renders no JSX.
- `exports`: `{ ".": "./dist/index.js", "./tui": "./dist/tui.js" }` and `files: ["dist"]`.
- `@opencode/plugin` goes in `devDependencies` pinned to the targeted release (2.2.5), plus `peerDependencies` `>=2.2 <3`.
- Watch `__dirname`/`import.meta.url` asset reads (the AGENTS.md blake3 lesson); keep none.

---

## Recommended architecture

### 4.2 `@devpad/opencode-inbox` (one package, two parts)

```
packages/opencode-inbox/
  package.json        exports ".": dist/index.js (server), "./tui": dist/tui.js; files: [dist]
  src/index.ts        SERVER part: id "devpad.inbox"; registers /upstream via ctx.command.transform
  src/upstream.ts     /upstream prompt template (tell agent: write body → devpad_upstream_file / `devpad upstream file`;
                      handle duplicates / repo_not_installed)
  src/tui.ts          TUI part: id "devpad.inbox.tui"; state-file watcher, matching, toast, accept, delivery
  src/state.ts        pure: parse state file (@devpad/schema/inbox), match items to {directory, project.canonical,
                      worktrees}, per-key dedupe, message id derivation, pending-until-session logic
  src/state.test.ts   + bunfig.toml (network-guard preload)
```

TUI part flow (all local; no network):

1. **Read.** Read the daemon state file (Bun file read plus `fs.watch`, with a slow poll fallback) and parse it
   with the bundled schema. The TUI cannot read `ctx.location` canonical/worktree info directly, so take the
   location from `context.location` / `data.location.vcs.info()`. Match an item when its workspace equals the session
   directory, its project root, or one of the project's worktrees. The worktree list comes from
   `context.client.worktree.list({ projectID })`.
2. **Dedupe.** `context.storage.store("seen", …)` is durable and **live-synced across TUIs**
   (`tui/context.d.ts:11-13`). Toast once per item key across all open TUIs.
3. **Toast.** `ui.toast.show({ title: "devpad inbox", message: "<repo>#<n>: <title> — /inbox to accept",
sessionID })`. Toasts have no buttons, so accept happens through a TUI slash command `/inbox` (`keymap.layer`
   `slash`) that opens `ui.dialog.select` over matching items, with Accept / Dismiss actions.
4. **Accept.**
   - Target: `sid = ui.router.current()` when it is a session in the matching location. Otherwise keep the item
     pending in plugin storage and deliver on the next `session` route in that location.
   - Deliver: `client.session.prompt({ sessionID: sid, id: "msg_devpad_<key>", text: <issue context>,
delivery: "queue", metadata: { devpad_inbox: key } })`. The server's inbox gives queue-until-idle, durability
     and idempotency.
   - Ack: run `devpad inbox accept <id>` (or `dismiss`) through `Bun.spawn`. The plugin never writes the state file.
5. **Events.** Use `data.on("session.inbox.delivered", …)` to confirm delivery (and optionally toast
   "started"). `session.execution.*` is only needed for UI hints; the queueing is server-side.

The server part stays thin: `/upstream` only. It must not try to toast or guess the focused session (Q1). An
optional `./rpc` part is unnecessary for v1.

Config (4.4, dotfiles): `"plugins": ["-opencode.plan", "@devpad/opencode-inbox@^0.1.0"]`. A range is right for a
first-party package that should track releases.

### 4.3 CLI auto mode

After AD-16 gating, the claim, and `git worktree add <wt>`:

```
open_detached_command(cwd = <wt>,
  opencode run --agent build --title "devpad: <owner/repo>#<n>" --format json "<issue prompt>")
```

- It runs on the shared background service, so the session is visible and attachable from any TUI. That is how a
  human answers `ask` permissions; do **not** pass `--standalone`.
- Don't pass `--auto` by default. If auto-approve is wanted, make it an explicit per-machine opt-in, or use
  `session.create({ permissions: [...] })` scoped rules.
- To record the session id, read the first NDJSON line's `sessionID`. To avoid blocking the daemon, use the API
  pair instead: `opencode api session.create` (`location.directory = <wt>`, `agent: "build"`) then `opencode api
session.prompt` (`delivery: "queue"`). Both return after admission, and need no tmux window.
- Recommendation: the API pair from the daemon (non-blocking, deterministic id capture), with `opencode run` in a
  detached window as the fallback when a visible log is wanted.

### Not verified, but low risk

- Busy-session `queue` ordering in a real model turn (documented; not run, to avoid model and network calls).
- `/upstream` appearing in live TUI slash completion (registry proven via `/api/command`).
- A TUI toast rendered on screen (API from types plus the owner's TUI plugin; no TUI was launched).
