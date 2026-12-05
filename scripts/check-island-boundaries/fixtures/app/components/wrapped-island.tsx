import IslandBoundary from "@devpad/core/ui/island-boundary";

export default function WrappedIsland(props: { label: string }) {
	return (
		<IslandBoundary component="WrappedIsland">
			<span>{props.label}</span>
		</IslandBoundary>
	);
}
