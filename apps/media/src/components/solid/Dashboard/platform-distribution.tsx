import { For } from "solid-js";
import type { PlatformCount } from "@/utils/analytics";
import { format } from "@/utils/formatters";
import PlatformIcon from "../platform-icon";

type PlatformDistributionProps = {
	platforms: PlatformCount[];
};

export default function PlatformDistribution(props: PlatformDistributionProps) {
	return (
		<div class="distribution-list">
			<For each={props.platforms}>
				{(platform) => (
					<div class="distribution-row">
						<span class={`distribution-label platform-${platform.platform}`}>
							<span class="media-platform-tint">
								<PlatformIcon platform={platform.platform} size={16} />
							</span>
							<span>{format.platform(platform.platform)}</span>
						</span>
						<progress
							class="distribution-bar"
							max={100}
							value={platform.percentage}
							aria-label={`${format.platform(platform.platform)}: ${String(Math.round(platform.percentage))}%`}
						/>
						<span class="distribution-count">{platform.count}</span>
					</div>
				)}
			</For>
		</div>
	);
}
