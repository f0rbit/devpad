/**
 * @module scripts/smoke
 *
 * Phase 3 (task 3.7): the `smoke` verb — deployed liveness, seconds, no
 * identity. Per target:
 * - main / preview: `GET /health` → 200 + `config_ok: true`, `GET /` →
 *   200 + closing `</html>`.
 * - orchestrator: `GET /health` → 200 + `config_ok: true`.
 *
 * Pure probe runner over an injected fetch; the CLI shell at the bottom
 * prints FAIL lines and exits 1 naming the failing probe. The health
 * schema and the target table are exported for `check.ts`.
 */
import { err, ok, try_catch_async, type Result } from "@f0rbit/corpus";
import { z } from "zod";

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type Target = "main" | "preview" | "orchestrator";

export const TARGETS: readonly Target[] = ["main", "preview", "orchestrator"];

export type ScriptName = "devpad-unified" | "devpad-unified-preview" | "devpad-pipelines";

export type TargetDefaults = {
	base: string;
	script: ScriptName;
};

/** Canonical deployed hosts (wrangler.toml routes + the orchestrator URL). */
export const target_defaults: Record<Target, TargetDefaults> = {
	main: { base: "https://devpad.tools", script: "devpad-unified" },
	preview: { base: "https://staging.devpad.tools", script: "devpad-unified-preview" },
	orchestrator: { base: "https://devpad-pipelines.dev-818.workers.dev", script: "devpad-pipelines" },
};

export const health_schema = z.object({
	status: z.string(),
	timestamp: z.string(),
	config_ok: z.boolean(),
	missing: z.array(z.string()),
});

export type HealthBody = z.infer<typeof health_schema>;

export type Probe = { name: string; ok: boolean; detail: string };

const pass = (name: string, detail: string): Probe => ({ name, ok: true, detail });
const fail = (name: string, detail: string): Probe => ({ name, ok: false, detail });

const CLOSING_HTML = "</html>";

/** Fetch + read the body text. Network failures become probe failures, never throws. */
const fetch_text = async (do_fetch: FetchFn, url: string): Promise<{ status: number; body: string } | null> => {
	const fetched = await try_catch_async(
		() => do_fetch(url, { redirect: "follow" }),
		() => null,
	);
	if (!fetched.ok) return null;
	const text = await try_catch_async(
		() => fetched.value.text(),
		() => null,
	);
	if (!text.ok) return null;
	return { status: fetched.value.status, body: text.value };
};

const fetch_json = async (do_fetch: FetchFn, url: string): Promise<{ status: number; body: unknown } | null> => {
	const fetched = await try_catch_async(
		() => do_fetch(url, { redirect: "follow" }),
		() => null,
	);
	if (!fetched.ok) return null;
	const body = await try_catch_async(
		async (): Promise<unknown> => {
			const parsed: unknown = await fetched.value.json();
			return parsed;
		},
		() => null,
	);
	if (!body.ok) return null;
	return { status: fetched.value.status, body: body.value };
};

const health_probe = (name: string, result: { status: number; body: unknown } | null): Probe => {
	if (result === null) return fail(name, "no response (network error or non-JSON body)");
	const parsed = health_schema.safeParse(result.body);
	if (parsed.success && !parsed.data.config_ok)
		return fail(name, `config_ok is false — missing: ${parsed.data.missing.join(", ") || "(none listed)"}`);
	if (result.status !== 200) return fail(name, `GET /health returned HTTP ${String(result.status)}`);
	if (!parsed.success) return fail(name, "GET /health body does not match the health contract");
	return pass(name, `config_ok (status "${parsed.data.status}")`);
};

const landing_probe = (name: string, result: { status: number; body: string } | null): Probe => {
	if (result === null) return fail(name, "no response (network error)");
	if (result.status !== 200) return fail(name, `GET / returned HTTP ${String(result.status)}`);
	if (!result.body.includes(CLOSING_HTML)) return fail(name, "response is not a complete HTML page (no </html>)");
	return pass(name, "landing renders");
};

/**
 * Run the smoke probes for one target. Every probe runs (no fail-fast) so
 * one run reports the full damage; exit-worthiness is `probes.some(!ok)`.
 */
export const run_smoke = async (input: { target: Target; base: string; fetch?: FetchFn }): Promise<Probe[]> => {
	const do_fetch = input.fetch ?? fetch;
	if (input.target === "orchestrator") {
		const health = await fetch_json(do_fetch, `${input.base}/health`);
		return [health_probe("health", health)];
	}
	const health = await fetch_json(do_fetch, `${input.base}/health`);
	const landing = await fetch_text(do_fetch, `${input.base}/`);
	return [health_probe("health", health), landing_probe("landing", landing)];
};

/* ─── CLI shell ──────────────────────────────────────────────────── */

const usage = `usage:
  bun scripts/smoke.ts --target main|preview|orchestrator [--base <url>]

--base overrides the canonical host for local testing.`;

const write_line = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

type SmokeCommand = { target: Target; base?: string };

const parse_args = (argv: readonly string[]): Result<SmokeCommand, string> => {
	const command: SmokeCommand = { target: "main" };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const value = argv.at(i + 1);
		if (flag === "--target") {
			if (value === undefined || !TARGETS.includes(value)) return err("--target must be main|preview|orchestrator");
			command.target = value;
			i += 1;
			continue;
		}
		if (flag === "--base") {
			if (value === undefined) return err("--base requires a value");
			command.base = value;
			i += 1;
			continue;
		}
		return err(`unknown argument: ${flag}\n${usage}`);
	}
	return ok(command);
};

export const run_cli = async (argv: readonly string[]): Promise<number> => {
	const command = parse_args(argv);
	if (!command.ok) {
		process.stderr.write(`smoke: ${command.error}\n`);
		return 2;
	}
	const base = command.value.base ?? target_defaults[command.value.target].base;
	const probes = await run_smoke({ target: command.value.target, base });
	for (const probe of probes) if (!probe.ok) write_line(`FAIL ${probe.name}: ${probe.detail}`);
	write_line(
		`— smoke ${command.value.target}: ${String(probes.filter((probe) => probe.ok).length)}/${String(probes.length)} probes ok —`,
	);
	return probes.some((probe) => !probe.ok) ? 1 : 0;
};

if (import.meta.main) {
	process.exitCode = await run_cli(process.argv.slice(2));
}
