import type { ProfileTimelineResponse } from "@/utils/types";

export const MAX_TIMELINE_PAGES = 10;

type PageResult<E> = { ok: true; value: ProfileTimelineResponse } | { ok: false; error: E };

export type FetchPage<E> = (before: string | undefined) => Promise<PageResult<E>>;

/**
 * Walks `next_before` until the profile timeline is exhausted or `max_pages` pages were read.
 * Pages never share a date (the cursor is the last group's date, exclusive), so groups concatenate.
 * The merged response keeps the last page's `has_more`, so a capped walk stays honest.
 */
export async function fetch_timeline_pages<E>(
	fetch_page: FetchPage<E>,
	max_pages = MAX_TIMELINE_PAGES,
): Promise<PageResult<E>> {
	const walk = async (
		before: string | undefined,
		pages: number,
		acc: ProfileTimelineResponse | null,
	): Promise<PageResult<E>> => {
		const result = await fetch_page(before);
		if (!result.ok) return result;

		const page = result.value;
		const merged: ProfileTimelineResponse = acc
			? { meta: page.meta, data: { groups: [...acc.data.groups, ...page.data.groups] } }
			: page;

		const next = page.meta.next_before;
		if (!page.meta.has_more || next === null || pages + 1 >= max_pages) return { ok: true, value: merged };
		return walk(next, pages + 1, merged);
	};

	return walk(undefined, 0, null);
}
