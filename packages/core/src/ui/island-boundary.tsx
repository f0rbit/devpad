/**
 * @module ui/island-boundary
 *
 * Wraps a Solid island root in an ErrorBoundary so a throwing island renders
 * a visible inline error instead of truncating the whole streamed Astro page
 * (production incident: StageGate threw during SSR and Astro cut the HTML
 * stream with no status-code signal -- found only via Cloudflare Workers
 * Logs. Buffered-SSR middleware is the status-code backstop; this boundary
 * keeps the rest of the page alive on top of that).
 *
 * Shared across all three Astro apps (moved here from
 * apps/main/src/components/solid/pipelines/island-boundary.tsx so blog and
 * media can adopt it). Core must not import an app's pulse module, so the
 * browser reporter is injected: apps/main registers its pulse `log.error`
 * via set_island_error_reporter() from its thin re-export wrapper. During
 * SSR there is no browser pulse, so errors fall back to console.error -- the
 * channel CF Workers Logs captures.
 *
 * Usage: each island component file wraps its own content root in
 * `<IslandBoundary>` (children stay Solid-compiled inside the island, so the
 * boundary is live in both the SSR pass and the hydrated tree).
 */
import { ErrorBoundary, type JSX } from "solid-js";

export type IslandErrorContext = {
	component: string;
	run_id?: string;
	package_id?: string;
	/** Defaults to `window.location.pathname` in the browser; irrelevant on the server. */
	route?: string;
};

export type IslandErrorAttrs = Record<string, string | undefined>;

export type IslandErrorReporter = (message: string, error: unknown, attrs: IslandErrorAttrs) => void;

let browser_reporter: IslandErrorReporter | null = null;

export const set_island_error_reporter = (reporter: IslandErrorReporter): void => {
	browser_reporter = reporter;
};

const island_error_attrs = (context: IslandErrorContext, route: string | undefined): IslandErrorAttrs => ({
	component: context.component,
	run_id: context.run_id,
	package_id: context.package_id,
	route,
});

export const report_island_error = (context: IslandErrorContext, error: unknown): void => {
	const message = error instanceof Error ? error.message : String(error);
	const route = context.route ?? (typeof window !== "undefined" ? window.location.pathname : undefined);
	const attrs = island_error_attrs(context, route);
	if (typeof window === "undefined" || !browser_reporter) {
		console.error(`[island] ${context.component} failed to render: ${message}`, attrs);
		return;
	}
	browser_reporter(`[island] ${context.component} failed to render: ${message}`, error, attrs);
};

type IslandBoundaryProps = IslandErrorContext & {
	children: JSX.Element;
};

export default function IslandBoundary(props: IslandBoundaryProps) {
	return (
		<ErrorBoundary
			fallback={(error, reset) => {
				report_island_error(props, error);
				return (
					<div
						data-testid="island-error"
						role="alert"
						class="stack stack-xs"
						style={{
							padding: "0.6rem 0.9rem",
							border: "1px solid var(--error, var(--item-red))",
							background: "var(--error-bg, var(--bg-alt))",
							"border-radius": "var(--radius, 4px)",
						}}
					>
						<span class="text-sm">
							This section failed to render — {error instanceof Error ? error.message : String(error)}
						</span>
						<button
							type="button"
							onClick={() => {
								reset();
							}}
							class="text-sm"
							style={{
								color: "var(--text-link)",
								background: "none",
								border: "none",
								padding: 0,
								cursor: "pointer",
								"text-align": "left",
							}}
						>
							Retry
						</button>
					</div>
				);
			}}
		>
			{props.children}
		</ErrorBoundary>
	);
}
