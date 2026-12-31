# devpad inbox — sketchybar example

A published example widget (devpad-inbox task 3.3) showing the count of open
inbox items from the local daemon state, red when anything needs you, with a
popup listing the items.

## Prerequisites

1. The devpad CLI is installed and you ran `devpad inbox install`, so
   `devpad inbox daemon` polls the API and keeps
   `~/.local/state/devpad/inbox.json` fresh.
2. `devpad inbox status --json` works from a plain shell (verify before
   blaming the widget):

   ```
   devpad inbox status --json
   ```

## Install

Copy the file into your sketchybar items directory and let your config load
it (sketchybar loads every item in `items/` automatically in most setups):

```
cp examples/sketchybar/devpad-inbox.lua ~/.config/sketchybar/items/
```

## JSON shape

The widget parses `devpad inbox status --json` as:

```json
{
	"total": 3,
	"needs_you": 1,
	"by_project": { "widgets": 3 },
	"items": [
		{
			"key": "issue_opened:7",
			"kind": "issue_opened",
			"title": "Fix the frobnicator",
			"repo": "acme/widgets",
			"number": 7
		}
	]
}
```

`needs_you` includes everything waiting on you (`kind: "review"` items: deploy
approvals, sign-offs, blocking comments, scan reviews), which may have no `repo`.

This is the published `devpad inbox status --json` contract (more keys —
`version`, `machine`, `counts`, `services`, … — are present and ignored). The
count logic only needs `total` and `needs_you`; the popup needs `items`.
`devpad` must be on sketchybar's `PATH`, and `devpad inbox install` must have
run (the daemon keeps the local state file this command reads).

## Customisation

Everything user-specific is at the top of the file: the poll command
(`INBOX_CMD`), the poll interval (`UPDATE_FREQ`), the popup row cap, the
color palette and the icon. The widget degrades to a grey, hidden-count
state when the CLI is missing or returns garbage — it never errors.
