import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { DevpadLogo as CoreDevpadLogo } from "@devpad/core/ui";

export default function DevpadLogo(props: Parameters<typeof CoreDevpadLogo>[0]) {
	return (
		<IslandBoundary component="DevpadLogo">
			<CoreDevpadLogo {...props} />
		</IslandBoundary>
	);
}
