import { createEffect } from "solid-js";

/**
 * Ref that keeps a `<textarea>`'s `.value` in step with `value`. Use it
 * instead of a `value` prop on every `Textarea` in a Solid island.
 *
 * A `value` prop server-renders as a `value` attribute, which browsers ignore
 * on `<textarea>`, and Solid skips the property write while hydrating because
 * it assumes SSR already set it, so the field renders empty. Selects have the
 * same problem; mark `selected` on the matching `<option>` instead (that also
 * covers options that load after hydration).
 *
 * Workaround until @f0rbit/ui 0.2.4 lands, where `Textarea`/`Select` handle
 * hydration themselves; then drop this helper and go back to `value=`.
 */
export const bind_value =
	(value: () => string, ref?: (el: HTMLTextAreaElement) => void) =>
	(el: HTMLTextAreaElement): void => {
		ref?.(el);
		createEffect(() => {
			const next = value();
			if (el.value !== next) el.value = next;
		});
	};
