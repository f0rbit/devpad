import { onCleanup, onMount } from "solid-js";

/** Asks the browser to confirm leaving the page while `unsent` text would be lost. */
export function warn_before_unload(unsent: () => boolean): void {
	onMount(() => {
		const on_unload = (e: BeforeUnloadEvent) => {
			if (unsent()) e.preventDefault();
		};
		window.addEventListener("beforeunload", on_unload);
		onCleanup(() => {
			window.removeEventListener("beforeunload", on_unload);
		});
	});
}
