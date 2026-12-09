import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { Banner } from "@f0rbit/ui";
import ChevronRight from "lucide-solid/icons/chevron-right";
import FolderPlus from "lucide-solid/icons/folder-plus";
import ListChecks from "lucide-solid/icons/list-checks";
import ScanText from "lucide-solid/icons/scan-text";
import { createSignal, For, onMount, Show } from "solid-js";
import GithubIcon from "@/components/solid/github-icon";

const DISMISS_KEY = "devpad_welcome_dismissed";

type Props = {
	project_count: number;
};

type Step = {
	icon: typeof FolderPlus;
	title: string;
	description: string;
	href: string | null;
};

const STEPS: Step[] = [
	{
		icon: FolderPlus,
		title: "create a project",
		description: "Give it a name, a description and a status.",
		href: "/project/create",
	},
	{
		icon: GithubIcon,
		title: "link a GitHub repo",
		description: "Connect a repository to enable code scanning.",
		href: "/project/create",
	},
	{
		icon: ScanText,
		title: "run your first scan",
		description: "Scan your codebase for TODO and FIXME comments.",
		href: null,
	},
	{
		icon: ListChecks,
		title: "manage your tasks",
		description: "Review scanned tasks, set priorities and track progress.",
		href: "/todo",
	},
];

export function WelcomeBanner(props: Props) {
	return (
		<IslandBoundary component="WelcomeBanner">
			<WelcomeBannerContent {...props} />
		</IslandBoundary>
	);
}

function WelcomeBannerContent(props: Props) {
	const [visible, setVisible] = createSignal(false);

	onMount(() => {
		if (props.project_count > 0) return;
		const dismissed = localStorage.getItem(DISMISS_KEY);
		if (dismissed) return;
		setVisible(true);
	});

	const dismiss = () => {
		setVisible(false);
		localStorage.setItem(DISMISS_KEY, "true");
	};

	return (
		<Show when={visible()}>
			<Banner tone="info" title="welcome to devpad" onDismiss={dismiss} dismissLabel="dismiss welcome banner">
				<ol class="stack stack-sm welcome-steps">
					<For each={STEPS}>
						{(step, i) => (
							<li class="row row-sm row-start">
								<step.icon size={16} />
								<span class="stack welcome-step">
									<Show when={step.href} fallback={<strong>{`${String(i() + 1)}. ${step.title}`}</strong>}>
										{(href) => (
											<a href={href()} class="row row-sm">
												<strong>{`${String(i() + 1)}. ${step.title}`}</strong>
												<ChevronRight size={14} aria-hidden />
											</a>
										)}
									</Show>
									<span class="text-sm">{step.description}</span>
								</span>
							</li>
						)}
					</For>
				</ol>
			</Banner>
		</Show>
	);
}
