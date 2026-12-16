import { Badge } from "@f0rbit/ui";
import ArrowUpRight from "lucide-solid/icons/arrow-up-right";
import CircleCheck from "lucide-solid/icons/circle-check";
import CircleDot from "lucide-solid/icons/circle-dot";
import CircleSlash from "lucide-solid/icons/circle-slash";
import Package from "lucide-solid/icons/package";
import Unlink from "lucide-solid/icons/unlink";
import type { Component } from "solid-js";
import { Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import GithubIcon from "@/components/solid/github-icon";
import type { TaskIssueRead, UpstreamBlocker } from "@devpad/schema";
import {
	type IssueGlyphKind,
	issue_glyph,
	issue_tooltip,
	upstream_view,
	type UpstreamView,
} from "@/utils/github-issue";

type GlyphComponent = Component<{ size: number }>;

const GLYPHS: Record<IssueGlyphKind, GlyphComponent> = {
	open: CircleDot,
	closed: CircleCheck,
	not_planned: CircleSlash,
	detached: Unlink,
};

type IssueChipProps = {
	/** Chip text — `#n` in the outline (the project implies the repo, AD-4), the full `owner/name#n` on the canvas. */
	text: string;
	/** The mirror binding when the chip knows it (outline rows, canvas nodes). Absent for rail refs, which carry repo+number only. */
	issue?: TaskIssueRead | null;
	/** Tooltip override for the rail's state-less ref (falls back to the text itself). */
	title?: string;
	size?: number;
	class?: string;
};

/** D1-B: the square neutral `#n` chip with a state glyph (demo D1 option B). */
export function IssueChip(props: IssueChipProps) {
	const glyph = (): GlyphComponent => (props.issue ? GLYPHS[issue_glyph(props.issue)] : GithubIcon);
	const tooltip = (): string => props.title ?? (props.issue ? issue_tooltip(props.issue) : props.text);

	return (
		<Badge
			variant="default"
			shape="square"
			size="sm"
			class={props.class}
			title={tooltip()}
			data-testid="issue-chip"
			data-state={props.issue ? issue_glyph(props.issue) : "issue"}
		>
			<Dynamic component={glyph()} size={props.size ?? 11} />
			<span class="inbox-chip-ref">{props.text}</span>
		</Badge>
	);
}

type UpstreamChipProps = {
	blockers: UpstreamBlocker[];
	/** Injected clock — the staleness basis is the blocks link's `linked_at`. */
	now: Date;
	/** The project's mapped repo owner (shortens same-owner refs); null when the project has no repo. */
	contextOwner?: string | null;
	size?: number;
	class?: string;
};

/**
 * D4-B: the "waiting on someone else's repo" chip (demo D4 option B). Shows
 * the most stale blocker plus a `+N` for the rest; the full list lives in the
 * tooltip. Local `blocked` chips stay for in-project blockers only.
 */
export function UpstreamChip(props: UpstreamChipProps) {
	// Most stale first — the wire makes no order promise.
	const views = (): UpstreamView[] =>
		props.blockers
			.map((b) => upstream_view(b, props.now, props.contextOwner ?? null))
			.toSorted((a, b) => b.days - a.days);
	const first = () => views()[0];
	const more = () => views().length - 1;
	const tooltip = (): string =>
		views()
			.map((v) => `${v.full_ref} · ${v.state_text}${v.label ? ` · ${v.label}` : ""}`)
			.join("; ");

	return (
		<Show when={first()}>
			{(view) => (
				<Badge
					variant={view().tone}
					shape="square"
					size="sm"
					class={props.class}
					title={tooltip()}
					data-testid="upstream-chip"
					data-tone={view().tone}
				>
					<Show
						when={view().label === "awaiting release"}
						fallback={<ArrowUpRight size={props.size ?? 11} aria-hidden="true" />}
					>
						<Package size={props.size ?? 11} aria-hidden="true" />
					</Show>
					<span class="inbox-chip-ref">{view().ref}</span>
					<Show when={view().label}>
						<span class="inbox-chip-label"> · {view().label}</span>
					</Show>
					<Show when={more() > 0}>
						<span class="inbox-chip-label"> +{String(more())}</span>
					</Show>
				</Badge>
			)}
		</Show>
	);
}

/** The glyph behind an issue's state — also the leading mark of the canvas upstream line (demo D4-B). */
export function IssueGlyphIcon(props: { glyph: IssueGlyphKind; size?: number }) {
	return <Dynamic component={GLYPHS[props.glyph]} size={props.size ?? 12} aria-hidden="true" />;
}

/** The icon-only `↗` tail of a canvas cline: a 24px hit area, labelled for AT. */
export function ClineLink(props: { href: string; label: string }) {
	return (
		<a
			class="canvas-cline-open"
			href={props.href}
			target="_blank"
			rel="noreferrer"
			aria-label={props.label}
			title={props.label}
			onClick={(e) => {
				e.stopPropagation();
			}}
		>
			<ArrowUpRight size={12} aria-hidden="true" />
		</a>
	);
}
