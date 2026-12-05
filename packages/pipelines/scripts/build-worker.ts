/**
 * Bundle the orchestrator Worker the way `infra.ts` ships it, for the
 * workerd runtime harness (`tests/runtime/workerd.ts`).
 *
 * Alchemy (0.93.x) bundles `Worker({ entrypoint })` with esbuild inside
 * `lib/cloudflare/worker-bundle.js`, which its package `exports` does not
 * expose. This mirrors that file's `buildOptions` verbatim (target, loaders,
 * keepNames, defines, conditions, `cloudflare:*` external) with the SAME
 * esbuild major alchemy pins, and the entrypoint/compat settings come from
 * `worker-config.ts`, shared with `infra.ts`.
 *
 * The one piece not mirrored is alchemy's nodejs_compat v2 plugin (it
 * externalises `node:*` builtins workerd provides and polyfills the rest).
 * `node:*` is externalised here; any `node:` import in the bundle is listed so
 * a future one that needs a polyfill is visible, not silent.
 */
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import esbuild from "esbuild";
import { ORCHESTRATOR_WORKER } from "../worker-config";

const root = resolve(import.meta.dir, "../../..");
const ORCHESTRATOR_OUTDIR = join(root, ORCHESTRATOR_WORKER.bundle_dir);

const build = async (): Promise<number> => {
	rmSync(ORCHESTRATOR_OUTDIR, { recursive: true, force: true });
	const result = await esbuild.build({
		entryPoints: [ORCHESTRATOR_WORKER.entrypoint],
		absWorkingDir: root,
		outdir: ORCHESTRATOR_OUTDIR,
		target: "es2022",
		loader: { ".js": "jsx", ".mjs": "jsx", ".cjs": "jsx", ".sql": "text" },
		format: "esm",
		jsxFactory: "React.createElement",
		jsxFragment: "React.Fragment",
		keepNames: true,
		sourcemap: true,
		metafile: true,
		write: true,
		bundle: true,
		define: { "navigator.userAgent": '"Cloudflare-Workers"', "process.env.NODE_ENV": '"undefined"' },
		conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:*", "node:*"],
		logLevel: "warning",
	});
	const node_imports = new Set(
		Object.values(result.metafile.inputs).flatMap((input) =>
			input.imports.filter((entry) => entry.path.startsWith("node:")).map((entry) => entry.path),
		),
	);
	if (node_imports.size > 0) console.warn(`orchestrator bundle imports node builtins: ${[...node_imports].join(", ")}`);
	console.log(`orchestrator bundle: ${join(ORCHESTRATOR_OUTDIR, "index.js")}`);
	return result.errors.length === 0 ? 0 : 1;
};

build().then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error("orchestrator build failed:", error);
		process.exit(1);
	},
);
