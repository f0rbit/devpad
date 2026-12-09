import IslandBoundary from "@/lib/island-boundary";
import { getBrowserClient } from "@devpad/core/ui/client";
import type { AuthUser } from "@devpad/schema/bindings";
import { SettingRow } from "@devpad/core/ui";
import { Banner, Button, Fieldset, KeyValue, type KeyValueItem, Spinner } from "@f0rbit/ui";
import { type Component, createSignal, For, Show } from "solid-js";
import { unwrap } from "@/lib/client";
import { run_task } from "@/lib/run-task";
import { date } from "../../lib/date-utils";
import DevpadConnection from "./devpad-connection";
import TokenForm from "./token-form";
import TokenList from "./token-list";

type User = NonNullable<AuthUser> & {
	username?: string;
	email?: string | null;
	created_at?: string;
	updated_at?: string;
};

type Token = {
	id: string;
	name: string | null;
	note: string | null;
	enabled: boolean;
	created_at: string;
};

type IntegrationDisplay = {
	id: string;
	name: string;
	connected: boolean;
	username?: string;
};

type SettingsPageProps = {
	initialUser?: User | null;
	initialTokens?: Token[];
};

const integrations: IntegrationDisplay[] = [
	{ id: "devto", name: "DEV.to", connected: false },
	{ id: "medium", name: "Medium", connected: false },
	{ id: "github", name: "GitHub", connected: false },
	{ id: "hashnode", name: "Hashnode", connected: false },
];

const handleIntegrationClick = (integration: IntegrationDisplay) => {
	alert(`${integration.name} publishing isn't available yet.`);
};

const profileItems = (userData: User): KeyValueItem[] => [
	{ label: "username", value: userData.username ?? userData.name },
	{ label: "email", value: userData.email ?? "not set" },
	{ label: "user id", value: userData.id, mono: true },
	...(userData.created_at ? [{ label: "created", value: date.format(userData.created_at) }] : []),
];

const SettingsPageContent: Component<SettingsPageProps> = (props) => {
	const [user] = createSignal<User | null>(props.initialUser ?? null);

	const [tokens, setTokens] = createSignal<Token[]>(props.initialTokens ?? []);
	const [tokensLoading, setTokensLoading] = createSignal(false);
	const [tokensError, setTokensError] = createSignal<string | null>(null);

	const [showModal, setShowModal] = createSignal(false);

	const fetchTokens = async () => {
		try {
			const data = unwrap(await getBrowserClient().blog.tokens.list());
			setTokens(data.tokens);
		} catch (error) {
			console.error("[settings] token fetch failed:", error);
			setTokensError("The token list didn't load.");
		} finally {
			setTokensLoading(false);
		}
	};

	const refetchTokens = () => {
		setTokensLoading(true);
		setTokensError(null);
		run_task(fetchTokens(), { component: "settings-page", action: "fetch-tokens" });
	};

	const handleToggle = async (id: string, enabled: boolean) => {
		setTokensError(null);
		try {
			unwrap(await getBrowserClient().blog.tokens.update(id, { enabled }));
			refetchTokens();
		} catch (error) {
			console.error("[settings] token update failed:", error);
			setTokensError("The token wasn't updated.");
		}
	};

	const handleDelete = async (id: string) => {
		setTokensError(null);
		try {
			unwrap(await getBrowserClient().blog.tokens.delete(id));
			refetchTokens();
		} catch (error) {
			console.error("[settings] token delete failed:", error);
			setTokensError("The token wasn't deleted.");
		}
	};

	const handleCreate = async (data: { name: string; note?: string }): Promise<{ key: string }> => {
		const result = unwrap(await getBrowserClient().blog.tokens.create(data));
		refetchTokens();
		return { key: result.token };
	};

	return (
		<div class="stack stack-lg">
			<Fieldset legend="profile" description="managed by devpad">
				<Show when={user()} keyed fallback={<p class="text-sm text-muted">Not signed in.</p>}>
					{(userData) => <KeyValue bare items={profileItems(userData)} />}
				</Show>
				<a href="https://devpad.tools/settings" target="_blank" rel="noopener noreferrer" class="text-sm">
					devpad settings →
				</a>
			</Fieldset>

			<Fieldset legend="integrations">
				<div>
					<For each={integrations}>
						{(integration) => (
							<SettingRow
								label={integration.name}
								description={integration.connected ? `@${integration.username ?? ""}` : "not connected"}
							>
								<Button
									variant="secondary"
									size="sm"
									onClick={() => {
										handleIntegrationClick(integration);
									}}
								>
									{integration.connected ? "disconnect" : "connect"}
								</Button>
							</SettingRow>
						)}
					</For>
				</div>
			</Fieldset>

			<Fieldset legend="devpad">
				<DevpadConnection />
			</Fieldset>

			<Fieldset legend="api tokens" count={tokens().length}>
				<Show when={tokensError()}>
					{(message) => (
						<Banner tone="error" title="couldn't change tokens">
							{message()}
						</Banner>
					)}
				</Show>

				<Show when={tokensLoading()}>
					<Spinner size="sm" />
				</Show>

				<TokenList
					tokens={tokens()}
					onToggle={(id, enabled) => {
						run_task(handleToggle(id, enabled), { component: "settings-page", action: "toggle" });
					}}
					onDelete={(id) => {
						run_task(handleDelete(id), { component: "settings-page", action: "delete" });
					}}
				/>

				<div class="row">
					<Button variant="primary" onClick={() => setShowModal(true)}>
						create token
					</Button>
				</div>
			</Fieldset>

			<TokenForm isOpen={showModal()} onSubmit={handleCreate} onClose={() => setShowModal(false)} />
		</div>
	);
};

export default function SettingsPage(props: SettingsPageProps) {
	return (
		<IslandBoundary component="SettingsPage">
			<SettingsPageContent {...props} />
		</IslandBoundary>
	);
}
