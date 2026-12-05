/**
 * Thin re-export of the shared island boundary (packages/core/src/ui/
 * island-boundary.tsx) so existing `@/components/solid/pipelines/island-boundary`
 * imports keep working. Registers apps/main's browser pulse reporter here --
 * core never imports `@/lib/pulse`.
 */
import { log } from "@/lib/pulse";
import { set_island_error_reporter } from "@devpad/core/ui/island-boundary";

set_island_error_reporter((message, error, attrs) => {
	log.error(message, error, attrs);
});

export {
	default,
	report_island_error,
	set_island_error_reporter,
	type IslandErrorContext,
} from "@devpad/core/ui/island-boundary";
