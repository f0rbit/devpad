import IslandBoundary from "@/components/solid/pipelines/island-boundary";
import { DevpadAuth } from "@devpad/core/ui";

export default function GithubLogin() {
	return (
		<IslandBoundary component="GithubLogin">
			<GithubLoginContent />
		</IslandBoundary>
	);
}

function GithubLoginContent() {
	return <DevpadAuth user={null} variant="sub" />;
}
