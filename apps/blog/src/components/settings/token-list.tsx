import { SettingRow } from "@devpad/core/ui";
import { Button, Empty, Toggle } from "@f0rbit/ui";
import { type Component, For, Show } from "solid-js";
import { date } from "../../lib/date-utils";

type Token = {
	id: string;
	name: string | null;
	note: string | null;
	enabled: boolean;
	created_at: string;
};

type TokenListProps = {
	tokens: Token[];
	onToggle: (id: string, enabled: boolean) => void;
	onDelete: (id: string) => void;
};

const tokenMeta = (token: Token): string =>
	[token.note, `created ${date.format(token.created_at)}`, token.enabled ? "enabled" : "disabled"]
		.filter(Boolean)
		.join(" · ");

const TokenList: Component<TokenListProps> = (props) => {
	return (
		<Show
			when={props.tokens.length > 0}
			fallback={<Empty size="sm" title="no api tokens" description="A token lets a site read your published posts." />}
		>
			<div>
				<For each={props.tokens}>
					{(token) => (
						<SettingRow label={token.name ?? "unnamed token"} description={tokenMeta(token)}>
							<Toggle
								size="sm"
								checked={token.enabled}
								aria-label={`${token.enabled ? "disable" : "enable"} ${token.name ?? "token"}`}
								onChange={() => {
									props.onToggle(token.id, !token.enabled);
								}}
							/>
							<Button
								variant="ghost"
								size="sm"
								tone="error"
								onClick={() => {
									props.onDelete(token.id);
								}}
							>
								delete
							</Button>
						</SettingRow>
					)}
				</For>
			</div>
		</Show>
	);
};

export default TokenList;
