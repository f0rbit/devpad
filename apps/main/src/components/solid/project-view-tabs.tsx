import { Tab, TabList, TabPanel, Tabs } from "@f0rbit/ui";
import type { JSX } from "solid-js";
import type { ProjectTab } from "@/utils/project-view";

const TABS: readonly ProjectTab[] = ["canvas", "list"];

/**
 * Link tabs for the server-rendered project home. Rendered without hydration, so
 * every tab stays in the tab order (the library's roving tabindex needs script).
 */
export function ProjectViewTabs(props: { current: ProjectTab; slug: string; children: JSX.Element }) {
	return (
		<Tabs defaultValue={props.current}>
			<TabList aria-label="project view">
				{TABS.map((tab) => (
					<Tab
						value={tab}
						href={`/project/${encodeURIComponent(props.slug)}?view=${tab}`}
						tabIndex={0}
						aria-current={tab === props.current ? "page" : undefined}
					>
						{tab}
					</Tab>
				))}
			</TabList>
			<TabPanel value={props.current}>{props.children}</TabPanel>
		</Tabs>
	);
}
