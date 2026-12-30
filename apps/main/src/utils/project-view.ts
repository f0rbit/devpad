/** Which surface `/project/:id` renders, decided from the URL, the saved preference and the device. */
export type ProjectTab = "canvas" | "list";

export type ProjectView =
	| { tab: "canvas" }
	| { tab: "list"; mode: "flat" }
	| { tab: "list"; mode: "parent"; node: string | null };

export type ProjectViewInput = {
	mobile: boolean;
	view: string | null;
	group: string | null;
	node: string | null;
	cookie: string | null;
};

const list_view = (group: string | null, node: string | null): ProjectView => {
	const target = node === "" ? null : node;
	return target !== null || group === "parent"
		? { tab: "list", mode: "parent", node: target }
		: { tab: "list", mode: "flat" };
};

/** An explicit `?view=` wins; a `group` or `node` param only means something on the list. */
export function project_view(input: ProjectViewInput): ProjectView {
	const list = list_view(input.group, input.node);
	if (input.mobile) return list;
	if (input.view === "canvas") return { tab: "canvas" };
	if (input.view === "list") return list;
	if ((input.group ?? "") !== "" || (input.node ?? "") !== "") return list;
	return input.cookie === "list" ? list : { tab: "canvas" };
}

/** Only an explicit `?view=` on desktop is remembered. */
export function remembered_tab(input: Pick<ProjectViewInput, "mobile" | "view">): ProjectTab | null {
	if (input.mobile) return null;
	return input.view === "canvas" || input.view === "list" ? input.view : null;
}

/** The grouped list with the milestone lens open; other params in `search` are kept. */
export function milestones_href(slug: string, search = ""): string {
	const params = new URLSearchParams(search);
	params.set("view", "list");
	params.set("group", "parent");
	params.set("lens", "milestones");
	return `/project/${encodeURIComponent(slug)}?${params.toString()}`;
}

export const project_list_href = (slug: string, group?: "parent"): string =>
	`/project/${encodeURIComponent(slug)}?view=list${group ? `&group=${group}` : ""}`;
