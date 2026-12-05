/**
 * The orchestrator Worker's build-relevant settings — ONE source shared by
 * `infra.ts` (the deploy) and `scripts/build-worker.ts` (the bundle the
 * workerd runtime harness loads, `tests/runtime/workerd.ts`). Changing the
 * compat date/flags or entrypoint here changes both, so the harness can't
 * drift from what ships.
 */
export const ORCHESTRATOR_WORKER = {
	name: "devpad-pipelines",
	entrypoint: "./packages/pipelines/src/index.ts",
	compatibilityDate: "2026-05-01",
	compatibilityFlags: ["nodejs_compat"],
	durable_object_class: "PipelineRunDO",
	/** Repo-relative output of `bun run build:orchestrator` (entry module). */
	bundle_dir: "packages/pipelines/dist/worker",
} as const;
