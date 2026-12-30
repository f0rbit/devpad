# @devpad/cli

Command-line interface for devpad project and task management.

## Get an API Key

1. Sign up at [devpad.tools](https://devpad.tools)
2. Go to [devpad.tools/account](https://devpad.tools/account)
3. Generate an API key

## Installation

```bash
bun install -g @devpad/cli
```

Or run directly with bunx:

```bash
bunx @devpad/cli projects list
```

## Configuration

Set your API key as an environment variable:

```bash
export DEVPAD_API_KEY="your-api-key"
```

Or add it to your shell profile (`~/.bashrc`, `~/.zshrc`, etc.):

```bash
echo 'export DEVPAD_API_KEY="your-api-key"' >> ~/.zshrc
```

### Environment Variables

| Variable          | Required | Description                                         |
| ----------------- | -------- | --------------------------------------------------- |
| `DEVPAD_API_KEY`  | Yes      | Your API key from devpad.tools/account              |
| `DEVPAD_BASE_URL` | No       | API base URL (default: https://devpad.tools/api/v1) |

## Usage

### Projects

```bash
devpad projects list
devpad projects get <id-or-name>
```

### Tasks

```bash
devpad tasks list
devpad tasks list --project <project-id>
devpad tasks get <id>
devpad tasks create --title "My task" --project <project-id>
devpad tasks create --title "Bug fix" --project <id> --priority high --summary "Fix the login bug"
devpad tasks done <id>
devpad tasks todo <id>
devpad tasks delete <id> --yes   # --force for a protected task; refused while it has child tasks
devpad tasks history <id>
```

### Milestones

```bash
devpad milestones list
devpad milestones list --project <project-id>
devpad milestones create --name "v1.0" --project <project-id>
```

### Goals

```bash
devpad goals list
devpad goals create --name "Launch MVP" --milestone <milestone-id>
```

### Tags

```bash
devpad tags list
```

### GitHub

```bash
devpad github connect [--open]       # prints the account page; connecting needs a browser session
devpad github installations          # your connected GitHub App installations + repo counts
devpad github repos [--unmapped]     # repos of those installations, with linked project + open-issue count
devpad github sync <owner/name|id>   # force an immediate issue sync for one repo
devpad github branches <owner> <repo>
```

### User

```bash
devpad user history
devpad user preferences --user-id <id> --view list
```

## opencode plugin

This package is also an [opencode](https://opencode.ai) plugin (opencode 2.2 or later) for the devpad inbox. Add it to `plugins` in `opencode.json(c)`; the global config covers every project:

```jsonc
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": ["@devpad/cli"],
}
```

opencode installs it automatically. A bare name stays on the version it first installed (`opencode plugin update @devpad/cli` moves it); use `@devpad/cli@latest` to follow releases.

The plugin needs the CLI on your `PATH` and its daemon running, because it reads the daemon's state file and acks through the CLI:

```bash
bun install -g @devpad/cli
devpad inbox install
```

`devpad inbox install` writes the machine config (`~/.config/devpad/inbox.json`), which says where your repos live, and starts the launchd daemon. Without it the plugin stays silent.

One `plugins` entry loads both parts:

- **`/upstream <owner/name> <summary>`** (server part) walks the agent through filing an upstream issue with the MCP tool `devpad_upstream_file` or `devpad upstream file`, and handling each outcome: `duplicates` (attach, or `--force-new`), `repo_not_installed` (show the install URL and stop), `filed_unlinked` (retry, it is idempotent) and `--until released` for library dependencies.
- **Inbox delivery** (TUI part) toasts once per item, across all open TUIs, for items whose repo is this directory, a directory under it, or one of its git worktrees. **`/inbox`** lists them: **accept** queues an issue-context prompt into the current session (it runs when the session goes idle) and **dismiss** drops the item. Both ack through `devpad inbox accept|dismiss`.

The state file is `$XDG_STATE_HOME/devpad/inbox.json` (else `~/.local/state/devpad/inbox.json`). The plugin never writes it, makes no API calls and holds no keys. Issue bodies are never put in a prompt, issue titles appear only inside a fence, and accepting is always a human action. Items accepted with no open session are delivered when one is next opened there.

## Output Formats

All list and get commands support `--format` option:

```bash
devpad projects list --format json    # JSON output (default)
devpad projects list --format table   # Table output
```

JSON output can be piped to `jq` for further processing:

```bash
devpad projects list | jq '.[].name'
devpad tasks list | jq '.[] | select(.task.priority == "HIGH")'
```

## Examples

List all high-priority tasks:

```bash
devpad tasks list | jq '.[] | select(.task.priority == "HIGH") | .task.title'
```

Get task count per project:

```bash
devpad tasks list | jq 'group_by(.task.project_id) | map({project: .[0].task.project_id, count: length})'
```

Create a task and get its ID:

```bash
devpad tasks create --title "New feature" --project my-project | jq '.id'
```

## Development

```bash
bun install
bun run build
DEVPAD_API_KEY=your-key bun run src/index.ts projects list
```
