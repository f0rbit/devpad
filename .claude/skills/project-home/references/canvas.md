## Project home: canvas and list

`/project/:id` is the only project surface, with two link tabs, `canvas` and `list` (`ProjectViewTabs`); the choice is decided server-side by `utils/project-view.ts`. An explicit `?view=` wins and is remembered in the `canvas_view` cookie (desktop only); `group`/`node` params imply the list; phones (UA sniff at SSR, not a viewport check) always get the list and ship no canvas JS. `/overview`, `/work`, `/canvas` and `/tasks` redirect there; `/goals` and the milestone/goal forms go to `milestones_href`.

- `?view=list` is the tasks-page list (`TaskSorter`/`TaskCard`) scoped to the project.
- `?view=list&group=parent` is the outline (`solid/outline/`): `?node=` zooms, `&lens=milestones` opens the milestone lens once. A stale or foreign `?node=` falls back to the flat list.
- A zoomed human or approval task gets mark done / approve / request changes (`outline/approval-signoff.tsx`). A stage sign-off links to its subject task only while that task is at `plan` or `review` (it has a checkpoint card), otherwise to the approval task.

### Canvas (`solid/canvas/`)

`camera.ts` (framing, zoom, pan), `layout.ts` + `pack.ts` (positions), `spatial-index.ts` (culling), `canvas-node.tsx`, `canvas-surface.tsx`, `projections.ts`.

- **Layout.** Each connected component (parent_id "hierarchy" edges plus `task_link`s) is its own dagre pass, `LR` or `TB` by which fits the viewport better; components are shelf-packed and unconnected tasks sit in a grid below. Dagre owns positions and edge routing inside a component: only ever translate a whole component with its paths. Moved (pinned or agent-placed) nodes get fresh 2-point routes.
- **Cards** are 240x136 world units at every zoom level, plus one line per GitHub/upstream entry; what `layout.ts` reserves is what `canvas-node.tsx` draws. Card order in the grid is stable for the session so a status change never reshuffles it.
- **Framing.** The page opens on everything if that is readable (`READABLE_SCALE`), otherwise full size around the active work. The fit button (and `0`) fits all; at `map` it returns to the active work. Wheel zoom is fluid; level buttons and `+`/`-` animate to exact scales. Until the user navigates, resizes re-frame; afterwards they only clamp. The world stays `visibility: hidden` until first framed.
- **Overlays.** Every control container carries `data-canvas-hud`, which the pan pointer-capture, keyboard handler and census rely on; without it `setPointerCapture` swallows the button's click. Legend and shortcuts sit in a footer row below the viewport so they never cover cards.
- **Drag to pin** uses window listeners, not the pan capture. Pins persist in `project_view_state` (a projection, never task fields, last write wins).
- **Projections** (reviews, docs, pulse) load once, batched, after the first graph read and at `node`/`detail` zoom.
- **Solid traps.** Signals read inside imperative camera setters need `untrack()` or a caller's effect loops. `createMemo` runs once under `bun test` (SSR build), so camera derived values are plain functions. Guard `window` in `onCleanup` (SSR disposes the root).
- **E2E.** Wait on `.canvas-viewport`'s `data-canvas-ready` and `data-camera-settled`, never sleeps; `map` has no fixed scale, so read it from `.canvas-world`. Pin state is shared server-side, so drag tests need `--workers=1` when repeated.
