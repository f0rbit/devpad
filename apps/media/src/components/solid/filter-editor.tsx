import { Button, Empty, FormField, Input, Modal, ModalBody, ModalHeader, ModalTitle, Select } from "@f0rbit/ui";
import { X } from "lucide-solid";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";
import type { FilterKey, ProfileFilter } from "@devpad/schema/media";
import PlatformIcon from "./platform-icon";
import { ErrorDisplay, error_of, Loading } from "@devpad/core/ui";

type Account = {
	id: string;
	platform: string;
	platform_username: string | null;
};

type FilterEditorProps = {
	profileId: string;
	accounts: Account[];
	isOpen: boolean;
	onClose: () => void;
};

const FILTER_KEYS: FilterKey[] = ["repo", "subreddit", "keyword", "twitter_account"];

const toFilterKey = (value: string): FilterKey => FILTER_KEYS.find((k) => k === value) ?? "keyword";

/** GitHub repo rules are owned by the GitHub card's visibility panel — the editor never writes or lists them. */
const FILTER_KEYS_BY_PLATFORM: Record<string, string[]> = {
	github: ["keyword"],
	reddit: ["subreddit", "keyword"],
	twitter: ["twitter_account", "keyword"],
};

const FILTER_KEY_LABELS: Record<string, string> = {
	repo: "Repository",
	subreddit: "Subreddit",
	keyword: "Keyword",
	twitter_account: "Account",
};

const fetchFilters = async (profileId: string): Promise<ProfileFilter[]> => {
	const result = await getClient().media.profiles.filters.list(profileId);
	if (!result.ok) throw new Error(result.error.message);
	return result.value;
};

const getPlatformForAccount = (accounts: Account[], accountId: string): string | undefined =>
	accounts.find((a) => a.id === accountId)?.platform;

const getFilterKeysForPlatform = (platform: string): string[] => FILTER_KEYS_BY_PLATFORM[platform] ?? ["keyword"];

const formatFilterDescription = (filter: ProfileFilter): string => {
	const keyLabel = FILTER_KEY_LABELS[filter.filter_key] ?? filter.filter_key;
	return `${keyLabel}: ${filter.filter_value}`;
};

const isPanelOwned = (accounts: Account[], filter: ProfileFilter): boolean =>
	filter.filter_key === "repo" && getPlatformForAccount(accounts, filter.account_id) === "github";

const groupAccountsByPlatform = (accounts: Account[]): Map<string, Account[]> =>
	accounts.reduce((map, account) => {
		const existing = map.get(account.platform) ?? [];
		map.set(account.platform, [...existing, account]);
		return map;
	}, new Map<string, Account[]>());

export default function FilterEditor(props: FilterEditorProps) {
	const [filters, { refetch }] = createResource(() => fetchFilters(props.profileId));
	const editableFilters = () => (filters() ?? []).filter((filter) => !isPanelOwned(props.accounts, filter));

	const [accountId, setAccountId] = createSignal(props.accounts[0]?.id ?? "");
	const [filterType, setFilterType] = createSignal<"include" | "exclude">("include");
	const [filterKey, setFilterKey] = createSignal<FilterKey>("keyword");
	const [filterValue, setFilterValue] = createSignal("");
	const [adding, setAdding] = createSignal(false);
	const [error, setError] = createSignal<string | null>(null);

	const selectedPlatform = createMemo(() => getPlatformForAccount(props.accounts, accountId()));
	const availableFilterKeys = createMemo(() => getFilterKeysForPlatform(selectedPlatform() ?? ""));
	const groupedAccounts = createMemo(() => groupAccountsByPlatform(props.accounts));

	const handleAccountChange = (newAccountId: string) => {
		setAccountId(newAccountId);
		const platform = getPlatformForAccount(props.accounts, newAccountId);
		const keys = getFilterKeysForPlatform(platform ?? "");
		if (!keys.includes(filterKey())) {
			setFilterKey(toFilterKey(keys[0] ?? "keyword"));
		}
	};

	const addFilter = async () => {
		if (!accountId() || !filterValue().trim()) {
			setError("Please fill in all fields");
			return;
		}

		setAdding(true);
		setError(null);

		const result = await getClient().media.profiles.filters.add(props.profileId, {
			account_id: accountId(),
			filter_type: filterType(),
			filter_key: filterKey(),
			filter_value: filterValue().trim(),
		});

		if (result.ok) {
			setFilterValue("");
			await refetch();
		} else {
			setError(result.error.message);
		}

		setAdding(false);
	};

	const removeFilter = async (filterId: string) => {
		const result = await getClient().media.profiles.filters.remove(props.profileId, filterId);
		if (result.ok) {
			await refetch();
		} else {
			setError(result.error.message);
		}
	};

	const handleSubmit = (e: Event) => {
		e.preventDefault();
		run_task(addFilter(), { component: "filter-editor", action: "add" });
	};

	return (
		<Modal open={props.isOpen} onClose={props.onClose}>
			<ModalHeader>
				<ModalTitle>Content Filters</ModalTitle>
			</ModalHeader>

			<ModalBody>
				<Show when={filters.loading}>
					<Loading size="sm" message="Loading filters..." />
				</Show>

				<Show when={error_of(filters)}>
					<ErrorDisplay message="Failed to load filters" />
				</Show>

				<Show when={!filters.loading && !filters.error}>
					<div class="filter-list">
						<Show when={editableFilters().length === 0}>
							<Empty title="No filters configured" description="Add filters to include or exclude specific content." />
						</Show>

						<For each={editableFilters()}>
							{(filter) => (
								<FilterItem
									filter={filter}
									accounts={props.accounts}
									onRemove={() => {
										run_task(removeFilter(filter.id), { component: "filter-editor", action: "remove" });
									}}
								/>
							)}
						</For>
					</div>
				</Show>

				<form class="filter-add-form" onSubmit={handleSubmit}>
					<h6 class="text-muted font-medium">Add Filter</h6>

					<FormField label="Account">
						<Select
							value={accountId()}
							onChange={(e) => {
								handleAccountChange(e.currentTarget.value);
							}}
						>
							<For each={[...groupedAccounts().entries()]}>
								{([platform, accounts]) => (
									<optgroup label={formatPlatformLabel(platform)}>
										<For each={accounts}>
											{(account) => (
												<option value={account.id}>{account.platform_username ?? account.id.slice(0, 8)}</option>
											)}
										</For>
									</optgroup>
								)}
							</For>
						</Select>
					</FormField>

					<FormField label="Filter Type">
						<div class="filter-type-toggle">
							<button
								type="button"
								class={`filter-type-btn ${filterType() === "include" ? "filter-type-include filter-type-btn-active" : ""}`}
								onClick={() => setFilterType("include")}
							>
								Include
							</button>
							<button
								type="button"
								class={`filter-type-btn ${filterType() === "exclude" ? "filter-type-exclude filter-type-btn-active" : ""}`}
								onClick={() => setFilterType("exclude")}
							>
								Exclude
							</button>
						</div>
					</FormField>

					<Show when={availableFilterKeys().length > 1}>
						<FormField label="Filter Key">
							<Select value={filterKey()} onChange={(e) => setFilterKey(toFilterKey(e.currentTarget.value))}>
								<For each={availableFilterKeys()}>
									{(key) => <option value={key}>{FILTER_KEY_LABELS[key] ?? key}</option>}
								</For>
							</Select>
						</FormField>
					</Show>

					<Show when={selectedPlatform() === "github"}>
						<p class="text-muted text-sm">
							Which repositories show is set in the GitHub card's "What this profile shows" panel.
						</p>
					</Show>

					<FormField label="Value" error={error() ?? undefined}>
						<Input
							type="text"
							value={filterValue()}
							onInput={(e) => setFilterValue(e.currentTarget.value)}
							placeholder={getPlaceholder(filterKey())}
							error={!!error()}
						/>
					</FormField>

					<div class="filter-form-actions">
						<Button variant="primary" type="submit" disabled={adding() || !filterValue().trim()} loading={adding()}>
							Add Filter
						</Button>
					</div>
				</form>
			</ModalBody>
		</Modal>
	);
}

type FilterItemProps = {
	filter: ProfileFilter;
	accounts: Account[];
	onRemove: () => void;
};

function FilterItem(props: FilterItemProps) {
	const account = () => props.accounts.find((a) => a.id === props.filter.account_id);
	const isInclude = () => props.filter.filter_type === "include";

	return (
		<div class={`filter-item ${isInclude() ? "filter-item-include" : "filter-item-exclude"}`}>
			<div class="filter-item-icon">
				<PlatformIcon platform={account()?.platform ?? ""} size={16} />
			</div>
			<div class="filter-item-content">
				<span class={`filter-item-type ${isInclude() ? "filter-type-include" : "filter-type-exclude"}`}>
					{isInclude() ? "Include" : "Exclude"}
				</span>
				<span class="filter-item-description">{formatFilterDescription(props.filter)}</span>
				<Show when={account()?.platform_username}>
					<span class="filter-item-account text-faint text-xs">({account()?.platform_username})</span>
				</Show>
			</div>
			<Button icon variant="ghost" onClick={props.onRemove} label="Remove filter">
				<X size={16} />
			</Button>
		</div>
	);
}

const formatPlatformLabel = (platform: string): string => platform.charAt(0).toUpperCase() + platform.slice(1);

const getPlaceholder = (filterKey: string): string => {
	switch (filterKey) {
		case "repo":
			return "owner/repository";
		case "subreddit":
			return "programming";
		case "twitter_account":
			return "@username";
		case "keyword":
			return "search term";
		default:
			return "value";
	}
};
