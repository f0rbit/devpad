import IslandBoundary from "@/lib/island-boundary";
import { Step, Stepper } from "@f0rbit/ui";
import LayoutList from "lucide-solid/icons/layout-list";
import Link from "lucide-solid/icons/link";
import RefreshCw from "lucide-solid/icons/refresh-cw";

export default function HowItWorks() {
	return (
		<IslandBoundary component="HowItWorks">
			<HowItWorksContent />
		</IslandBoundary>
	);
}

function HowItWorksContent() {
	return (
		<section class="how-it-works-section">
			<h2>how it works</h2>
			<Stepper orientation="horizontal" class="how-it-works-stepper">
				<Step
					title="connect"
					description="Link your accounts with secure OAuth or API tokens."
					icon={<Link size={16} />}
					status="completed"
				/>
				<Step
					title="sync"
					description="Background sync runs every 5 minutes. Always up to date."
					icon={<RefreshCw size={16} />}
					status="completed"
				/>
				<Step
					title="browse"
					description="Your unified timeline, organized and searchable."
					icon={<LayoutList size={16} />}
					status="completed"
				/>
			</Stepper>
		</section>
	);
}
