/** Picks which part of a too-big canvas to open on. */

export type Card = {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	/** Set on active work; 0 is the most important. */
	readonly rank?: number;
};

type Choice = {
	readonly inside: readonly Card[];
	readonly active: number;
	readonly rank: number;
};

const NONE: Choice = { inside: [], active: 0, rank: Number.POSITIVE_INFINITY };

const choice_of = (inside: readonly Card[]): Choice => {
	const ranks = inside.flatMap((card) => card.rank ?? []);
	return { inside, active: ranks.length, rank: Math.min(Number.POSITIVE_INFINITY, ...ranks) };
};

/** Containing active work first, then most cards, then most active work, then the most important. */
const beats = (a: Choice, b: Choice): boolean => {
	const has = Number(a.active > 0) - Number(b.active > 0);
	const order = has || a.inside.length - b.inside.length || a.active - b.active;
	return order > 0 || (order === 0 && a.rank < b.rank);
};

/** Cards of a top-sorted column wholly inside `[top, bottom]`, scanning from `from`. */
const rows_within = (column: readonly Card[], from: number, bottom: number): Card[] => {
	const inside: Card[] = [];
	for (let i = from; i < column.length && column[i].y <= bottom; i++) {
		if (column[i].y + column[i].h <= bottom) inside.push(column[i]);
	}
	return inside;
};

/**
 * The cards wholly inside the best `size` window. Some best window always has
 * its left and top edges on a card's edges, so only those are tried.
 */
export function best_window(cards: readonly Card[], size: { readonly w: number; readonly h: number }): readonly Card[] {
	const by_top = cards.toSorted((a, b) => a.y - b.y || a.x - b.x);
	const ranked = cards.some((card) => card.rank !== undefined);
	const lefts = [...new Set(cards.map((card) => card.x))].toSorted((a, b) => a - b);

	return lefts.reduce((best, left) => {
		const column = by_top.filter((card) => card.x >= left && card.x + card.w <= left + size.w);
		// A column with fewer cards than the best window can't beat it.
		if (column.length < best.inside.length && (best.active > 0 || !ranked)) return best;
		return column.reduce((top_best, card, from) => {
			if (from > 0 && column[from - 1].y === card.y) return top_best;
			const next = choice_of(rows_within(column, from, card.y + size.h));
			return beats(next, top_best) ? next : top_best;
		}, best);
	}, NONE).inside;
}
