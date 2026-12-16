import Bot from "lucide-solid/icons/bot";
import { Show } from "solid-js";
import GithubIcon from "./github-icon";

type ProvenanceState = "created-and-modified" | "created" | "modified";

type AiProvenanceProps = {
	created_by?: "user" | "api" | "github" | null;
	modified_by?: "user" | "api" | "github" | null;
};

export function AiProvenance(props: AiProvenanceProps) {
	const is_api = () => props.created_by === "api" || props.modified_by === "api";
	const is_github = () => props.created_by === "github" || props.modified_by === "github";
	const show = () => is_api() || is_github();

	const state = (): ProvenanceState => {
		const created = props.created_by === "api";
		const modified = props.modified_by === "api";
		if (created && modified) return "created-and-modified";
		if (created) return "created";
		return "modified";
	};

	const label = () => {
		switch (state()) {
			case "created-and-modified":
				return "created & modified by AI";
			case "created":
				return "created by AI";
			case "modified":
				return "modified by AI";
		}
	};

	const github_label = () => (props.created_by === "github" ? "created from a github issue" : "updated from github");

	return (
		<Show when={show()}>
			<Show
				when={is_api()}
				fallback={
					<span class="ai-provenance ai-provenance--github" title={github_label()}>
						<GithubIcon size={16} />
					</span>
				}
			>
				<span class={`ai-provenance ai-provenance--${state()}`} title={label()}>
					<Bot size={16} />
				</span>
			</Show>
		</Show>
	);
}
