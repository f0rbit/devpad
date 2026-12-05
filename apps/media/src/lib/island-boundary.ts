/**
 * Shared island boundary re-export for media (packages/core/src/ui/
 * island-boundary.tsx). Registers the app's browser reporter once at module
 * load — every island root file imports this module, so the reporter is
 * always registered before a boundary can fire.
 */
import IslandBoundary from "@devpad/core/ui/island-boundary";
import { set_island_error_reporter } from "@devpad/core/ui/island-boundary";
import { createLogger } from "@devpad/core/utils/logger";

const logger = createLogger("media:island");

set_island_error_reporter((message, error, attrs) => {
	logger.error(message, error, attrs);
});

export default IslandBoundary;
