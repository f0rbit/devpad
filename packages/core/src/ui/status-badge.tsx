import { Badge, type BadgeSize } from "@f0rbit/ui";
import Archive from "lucide-solid/icons/archive";
import Ban from "lucide-solid/icons/ban";
import Check from "lucide-solid/icons/check";
import CircleDashed from "lucide-solid/icons/circle-dashed";
import CircleDot from "lucide-solid/icons/circle-dot";
import Clock from "lucide-solid/icons/clock";
import Flag from "lucide-solid/icons/flag";
import GitMerge from "lucide-solid/icons/git-merge";
import GitPullRequest from "lucide-solid/icons/git-pull-request";
import GitPullRequestClosed from "lucide-solid/icons/git-pull-request-closed";
import GitPullRequestDraft from "lucide-solid/icons/git-pull-request-draft";
import Hand from "lucide-solid/icons/hand";
import Hourglass from "lucide-solid/icons/hourglass";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import Pause from "lucide-solid/icons/pause";
import Rocket from "lucide-solid/icons/rocket";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import TriangleAlert from "lucide-solid/icons/triangle-alert";
import X from "lucide-solid/icons/x";
import { type Component, type JSX, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { BADGE_VARIANT, type StatusIcon, type StatusKind, type StatusKinds, status_spec } from "./status";

type IconComponent = Component<{ size?: number | string; "aria-hidden"?: boolean }>;

const ICONS: Record<StatusIcon, IconComponent> = {
	check: Check,
	x: X,
	clock: Clock,
	"loader-circle": LoaderCircle,
	"triangle-alert": TriangleAlert,
	pause: Pause,
	"rotate-ccw": RotateCcw,
	ban: Ban,
	hourglass: Hourglass,
	"circle-dashed": CircleDashed,
	"circle-dot": CircleDot,
	"git-merge": GitMerge,
	"git-pull-request": GitPullRequest,
	"git-pull-request-closed": GitPullRequestClosed,
	"git-pull-request-draft": GitPullRequestDraft,
	archive: Archive,
	rocket: Rocket,
	hand: Hand,
	flag: Flag,
};

export type StatusBadgeProps<K extends StatusKind> = {
	kind: K;
	value: StatusKinds[K];
	/** Leading dot in the tone colour. Default true; ignored when `icon` is set. */
	dot?: boolean;
	/** Show the status's lucide icon (12px) instead of the dot. */
	icon?: boolean;
	size?: BadgeSize;
	/** Overrides the map's label, e.g. "2 awaiting". Tone still comes from the map. */
	label?: JSX.Element;
	class?: string;
	"data-testid"?: string;
};

/** `<StatusBadge kind="run" value={run.status} />` — `value` narrows by `kind`. */
export function StatusBadge<K extends StatusKind>(props: StatusBadgeProps<K>) {
	const spec = () => status_spec(props.kind, props.value);
	const icon = () => {
		const name = spec().icon;
		return props.icon && name ? ICONS[name] : undefined;
	};
	const classes = () => {
		const hue = spec().hue;
		return [hue ? `status-hue-${hue}` : "", props.class ?? ""].filter(Boolean).join(" ") || undefined;
	};

	return (
		<Badge
			variant={BADGE_VARIANT[spec().tone]}
			dot={!icon() && (props.dot ?? true)}
			size={props.size}
			class={classes()}
			data-status-kind={props.kind}
			data-status={props.value}
			data-tone={spec().tone}
			data-testid={props["data-testid"]}
		>
			<Show when={icon()}>{(component) => <Dynamic component={component()} size={12} aria-hidden />}</Show>
			{props.label ?? spec().label}
		</Badge>
	);
}
