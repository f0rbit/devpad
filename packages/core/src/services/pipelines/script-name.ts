/**
 * @module core/services/pipelines/script-name
 *
 * Pure function to resolve the Cloudflare Worker script name for a pipeline
 * package and stage. Handles conventions (staging → `${name}-staging`, others
 * → `${name}`) and per-stage overrides.
 */

export type ScriptNameInput = {
	package: {
		name: string;
		script_name_overrides: Record<string, string> | null;
	};
	stage_name: string;
};

/** Workers no pipeline package may deploy to, whatever its name or override says. */
const CONTROL_PLANE_SCRIPTS: ReadonlySet<string> = new Set([
	"devpad-unified",
	"devpad-unified-preview",
	"devpad-pipelines",
	"vault",
	"pulse",
	"pulse-api",
	"alchemy-state",
	"alchemy-state-service",
]);

/**
 * False for a control-plane Worker, and for anything that isn't a plain Worker
 * name (the value becomes a Cloudflare API path segment).
 */
export const is_deployable_script_name = (script_name: string): boolean =>
	/^[a-z0-9][a-z0-9_-]*$/.test(script_name) && !CONTROL_PLANE_SCRIPTS.has(script_name);

export const resolve_script_name = (input: ScriptNameInput): string => {
	const { package: pkg, stage_name } = input;

	if (!pkg.name || pkg.name.trim() === "") {
		throw new Error("Package name is required");
	}

	if (!stage_name || stage_name.trim() === "") {
		throw new Error("Stage name is required");
	}

	// Check if there's an explicit override for this stage
	if (pkg.script_name_overrides && pkg.script_name_overrides[stage_name]) {
		return pkg.script_name_overrides[stage_name];
	}

	// Convention: "staging" → `${name}-staging`, all others → `${name}`
	if (stage_name === "staging") {
		return `${pkg.name}-staging`;
	}

	return pkg.name;
};
