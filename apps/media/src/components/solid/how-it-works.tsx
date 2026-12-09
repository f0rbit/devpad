import IslandBoundary from "@/lib/island-boundary";
import { Step, Stepper } from "@f0rbit/ui";

export default function HowItWorks() {
	return (
		<IslandBoundary component="HowItWorks">
			<HowItWorksContent />
		</IslandBoundary>
	);
}

// No `icon`: a completed Step shows its check mark instead, and @f0rbit/ui 0.2.2 still resolves
// an unrendered `icon` slot, which breaks hydration in this island.
function HowItWorksContent() {
	return (
		<section class="how-it-works-section">
			<h2>How it works</h2>
			<Stepper orientation="horizontal" class="how-it-works-stepper">
				<Step title="Connect" description="Link your accounts with secure OAuth or API tokens." status="completed" />
				<Step title="Sync" description="Background sync runs every 5 minutes. Always up to date." status="completed" />
				<Step title="Browse" description="Your unified timeline, organized and searchable." status="completed" />
			</Stepper>
		</section>
	);
}
