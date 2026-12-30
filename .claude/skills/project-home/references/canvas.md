## Project home: canvas and list

`/project/:id` is the only project surface, with two link tabs, `canvas` and `list` (`ProjectViewTabs`); the choice is decided server-side by `utils/project-view.ts`. An explicit `?view=` wins and is remembered in the `canvas_view` cookie (desktop only); `group`/`node` params imply the list; phones (UA sniff at SSR, not a viewport check) always get the list and ship no canvas JS. `/overview`, `/work`, `/canvas` and `/tasks` redirect there; `/goals` and the milestone/goal forms go to `milestones_href`.

- `?view=list` is the tasks-page list (`TaskSorter`/`TaskCard`) scoped to the project.
- `?view=list&group=parent` is the outline (`solid/outline/`): `?node=` zooms, `&lens=milestones` opens the milestone lens once. A stale or foreign `?node=` falls back to the flat list.
- A zoomed human or approval task gets mark done / approve / request changes (`outline/approval-signoff.tsx`). A stage sign-off links to its subject task only while that task is at `plan` or `review` (it has a checkpoint card), otherwise to the approval task.

### Canvas (`solid/canvas/`)

`camera.ts` (framing, zoom, pan), `layout.ts` + `pack.ts` (positions), `spatial-index.ts` (culling), `canvas-node.tsx`, `canvas-surface.tsx`, `projections.ts`.

- **Layout.** Each connected component (parent_id "hierarchy" edges plus `task_link`s) is its own dagre pass, `LR` or `TB` by which fits the viewport better; components are shelf-packed and unconnected tasks sit in a grid below. Dagre owns positions and edge routing inside a component: only ever translate a whole component with its paths. Moved (pinned or agent-placed) nodes get fresh 2-point routes.
- **Cards** are 240 wide and the same height at every zoom level. Height follows from which parts a card has, never from text length: two title lines, a kind line, one line per `chip_rows` entry and one per GitHub/upstream line (`card.ts`), each at a fixed CSS height, with nothing wrapping. `card_height` and `canvas-node.tsx` both read `chip_rows`; a new card part needs a fixed height in `main.css` and in `card.ts`. Long chips truncate. The `canvas-core` e2e overflow tests check it. A "ready" chip shows only when a task had blockers and all are done. Card order in the grid is stable for the session so a status change never reshuffles it.
- **Edges** run flat past every rank's cards and bend only in the gaps between ranks (`route_through_gaps`), because a curve between dagre's waypoints otherwise crosses neighbouring cards. Pinned nodes get straight routes, which can.
- **Framing.** The page opens on everything if that is readable (`READABLE_SCALE`), otherwise at `READABLE_SCALE` on the window holding the most cards while still containing active work (`frame.ts`). `layout.ts` picks `LR`/`TB` and the free grid's place (below or beside) by the same count. The fit button (and `0`) fits all; at `map` it returns to the active work. Wheel zoom is fluid; level buttons and `+`/`-` animate to exact scales. Until the user navigates, resizes re-frame; afterwards they only clamp. The world stays `visibility: hidden` until first framed.
- **Overlays.** Every control container carries `data-canvas-hud`, which the pan pointer-capture, keyboard handler and census rely on; without it `setPointerCapture` swallows the button's click. The "N in view" readout, legend and shortcuts sit in a footer row below the viewport so they never cover cards.
- **Drag to pin** uses window listeners, not the pan capture. Pins persist in `project_view_state` (a projection, never task fields, last write wins).
- **Projections** (reviews, docs, pulse) load once, batched, after the first graph read and at `node`/`detail` zoom.
- **Solid traps.** Signals read inside imperative camera setters need `untrack()` or a caller's effect loops. `createMemo` runs once under `bun test` (SSR build), so camera derived values are plain functions. Guard `window` in `onCleanup` (SSR disposes the root).
- **E2E.** Wait on `.canvas-viewport`'s `data-canvas-ready` and `data-camera-settled`, never sleeps; `map` has no fixed scale, so read it from `.canvas-world`. Pin state is shared server-side, so drag tests need `--workers=1` when repeated.
