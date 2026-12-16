import IslandBoundary from "@/lib/island-boundary";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
	Empty,
	FormField,
	Input,
	Section,
} from "@f0rbit/ui";
import Check from "lucide-solid/icons/check";
import Copy from "lucide-solid/icons/copy";
import Eye from "lucide-solid/icons/eye";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Trash2 from "lucide-solid/icons/trash-2";
import { createResource, createSignal, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { run_task } from "@/lib/run-task";
import { apiUrls, getClient } from "@/utils/client";
import { ErrorDisplay, error_of, Loading } from "@devpad/core/ui";

type ProfileFilter = {
	id: string;
	account_id: string;
	filter_type: "include" | "exclude";
	filter_key: string;
	filter_value: string;
};

type Profile = {
	id: string;
	slug: string;
	name: string;
	description: string | null;
	theme: string | null;
	created_at: string;
	updated_at: string;
	filters?: ProfileFilter[];
};

const fetchProfiles = async (): Promise<Profile[]> => {
	if (isServer) return [];
	const result = await getClient().media.profiles.list();
	if (!result.ok) {
		console.error("[ProfileList] Failed to fetch profiles:", result.error);
		throw new Error(result.error.message);
	}
	return result.value;
};

type ProfileFields = { name: string; slug: string; description: string };

const slug_of = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

export type ProfileSummary = Profile;

type ProfileListProps = {
	initialProfiles?: ProfileSummary[];
};

// Read profile slug from URL
const getSlugFromUrl = () => {
	if (isServer) return null;
	return new URLSearchParams(window.location.search).get("profile");
};

const getApiEndpoint = (slug: string): string => apiUrls.profiles(`/${slug}/timeline`);

const handleViewTimeline = (slug: string) => {
	window.location.href = `/timeline?profile=${encodeURIComponent(slug)}`;
};

export default function ProfileList(props: ProfileListProps) {
	return (
		<IslandBoundary component="ProfileList">
			<ProfileListContent {...props} />
		</IslandBoundary>
	);
}

function ProfileListContent(props: ProfileListProps) {
	const [fetchTrigger] = createSignal(0);

	const [profiles, { refetch }] = createResource(
		() => {
			const trigger = fetchTrigger();
			// Skip initial fetch if we have SSR data
			if (trigger === 0 && props.initialProfiles && props.initialProfiles.length > 0) {
				return null;
			}
			return trigger;
		},
		fetchProfiles,
		{ initialValue: props.initialProfiles ?? [] },
	);
	const currentSlug = () => getSlugFromUrl();
	const [editingProfile, setEditingProfile] = createSignal<Profile | null>(null);
	const [showCreateForm, setShowCreateForm] = createSignal(false);
	const [copiedSlug, setCopiedSlug] = createSignal<string | null>(null);

	const handleCopy = async (slug: string) => {
		const endpoint = getApiEndpoint(slug);
		await navigator.clipboard.writeText(endpoint);
		setCopiedSlug(slug);
		setTimeout(() => setCopiedSlug(null), 2000);
	};

	const [deleteError, setDeleteError] = createSignal<string | null>(null);

	const handleDelete = async (profile: Profile) => {
		if (!confirm(`Delete profile "${profile.name}"? This cannot be undone.`)) return;
		setDeleteError(null);
		const result = await getClient().media.profiles.delete(profile.id);
		if (!result.ok) {
			setDeleteError(result.error.message);
			return;
		}
		await refetch();
	};

	const create_button = (
		<Show when={!showCreateForm()}>
			<Button variant="secondary" size="sm" onClick={() => setShowCreateForm(true)}>
				<Plus size={16} />
				new profile
			</Button>
		</Show>
	);

	return (
		<Section
			title="profiles"
			description="Each profile is a curated view of your activity with its own API endpoint."
			actions={create_button}
		>
			<div class="stack stack-lg">
				<Show when={showCreateForm()}>
					<ProfileForm
						title="new profile"
						submitLabel="create profile"
						idPrefix="create-profile"
						initial={{ name: "", slug: "", description: "" }}
						autoSlug
						onSubmit={async (fields) => {
							const result = await getClient().media.profiles.create({
								name: fields.name,
								slug: fields.slug,
								description: fields.description || undefined,
							});
							if (!result.ok) return result.error.message;
							// A full navigation refreshes the SSR profile selector in the header.
							window.location.href = `/connections?profile=${encodeURIComponent(result.value.slug)}`;
							return null;
						}}
						onCancel={() => setShowCreateForm(false)}
					/>
				</Show>

				<Show when={profiles.loading}>
					<Loading message="loading profiles…" />
				</Show>

				<Show when={error_of(profiles)}>
					{(failure) => <ErrorDisplay prefix="couldn't load profiles" message={failure().message} />}
				</Show>

				<Show when={deleteError()}>
					{(message) => <ErrorDisplay prefix="couldn't delete the profile" message={message()} />}
				</Show>

				<Show when={!profiles.loading && !profiles.error && profiles().length === 0}>
					<Empty
						title="no profiles yet"
						description="A profile is a curated view of your activity, served by its own API endpoint."
					/>
				</Show>

				<Show when={!profiles.loading && !profiles.error && profiles().length > 0}>
					<For each={profiles()}>
						{(profile) => (
							<Show
								when={editingProfile()?.id === profile.id}
								fallback={
									<ProfileCard
										profile={profile}
										isCurrent={currentSlug() === profile.slug}
										onView={() => {
											handleViewTimeline(profile.slug);
										}}
										onEdit={() => setEditingProfile(profile)}
										onDelete={() => {
											run_task(handleDelete(profile), { component: "profile-list", action: "delete" });
										}}
										onCopy={() => {
											run_task(handleCopy(profile.slug), { component: "profile-list", action: "copy" });
										}}
										copied={copiedSlug() === profile.slug}
									/>
								}
							>
								<ProfileForm
									title="edit profile"
									submitLabel="save changes"
									idPrefix="edit-profile"
									initial={{ name: profile.name, slug: profile.slug, description: profile.description ?? "" }}
									onSubmit={async (fields) => {
										const result = await getClient().media.profiles.update(profile.id, {
											name: fields.name,
											slug: fields.slug,
											description: fields.description || null,
										});
										if (!result.ok) return result.error.message;
										setEditingProfile(null);
										run_task(Promise.resolve(refetch()), { component: "profile-list", action: "refetch" });
										return null;
									}}
									onCancel={() => setEditingProfile(null)}
								/>
							</Show>
						)}
					</For>
				</Show>
			</div>
		</Section>
	);
}

type ProfileCardProps = {
	profile: Profile;
	isCurrent: boolean;
	onView: () => void;
	onEdit: () => void;
	onDelete: () => void;
	onCopy: () => void;
	copied: boolean;
};

function ProfileCard(props: ProfileCardProps) {
	const endpoint = apiUrls.profiles(`/${props.profile.slug}/timeline`);

	return (
		<Card class="profile-card" data-current={props.isCurrent ? "true" : undefined}>
			<CardHeader class="row row-between row-start">
				<div class="stack stack-sm profile-card-text">
					<div class="row row-sm">
						<CardTitle>{props.profile.name}</CardTitle>
						<Show when={props.isCurrent}>
							<Badge variant="accent" size="sm">
								viewing
							</Badge>
						</Show>
					</div>
					<CardDescription>/{props.profile.slug}</CardDescription>
				</div>
				<div class="row row-sm">
					<Button icon variant="ghost" label="view timeline" onClick={props.onView}>
						<Eye size={16} />
					</Button>
					<Button icon variant="ghost" label="edit profile" onClick={props.onEdit}>
						<Pencil size={16} />
					</Button>
					<Button icon variant="ghost" tone="error" label="delete profile" onClick={props.onDelete}>
						<Trash2 size={16} />
					</Button>
				</div>
			</CardHeader>

			<Show when={props.profile.description}>
				<CardContent>
					<p class="text-subtle text-sm">{props.profile.description}</p>
				</CardContent>
			</Show>

			<CardFooter>
				<code class="profile-endpoint font-mono text-xs truncate">{endpoint}</code>
				<Button icon variant="ghost" label={props.copied ? "copied" : "copy endpoint"} onClick={props.onCopy}>
					<Show when={props.copied} fallback={<Copy size={16} />}>
						<Check size={16} class="profile-copied" />
					</Show>
				</Button>
			</CardFooter>
		</Card>
	);
}

type ProfileFormProps = {
	title: string;
	submitLabel: string;
	idPrefix: string;
	initial: ProfileFields;
	/** Fill the slug from the name as it's typed (new profiles only). */
	autoSlug?: boolean;
	/** Resolves with an error message to show, or null on success. */
	onSubmit: (fields: ProfileFields) => Promise<string | null>;
	onCancel: () => void;
};

function ProfileForm(props: ProfileFormProps) {
	const [name, setName] = createSignal(props.initial.name);
	const [slug, setSlug] = createSignal(props.initial.slug);
	const [description, setDescription] = createSignal(props.initial.description);
	const [error, setError] = createSignal<string | null>(null);
	const [submitting, setSubmitting] = createSignal(false);

	const handleSubmit = async (e: Event) => {
		e.preventDefault();
		if (!name().trim() || !slug().trim()) {
			setError("Name and slug are required.");
			return;
		}
		setSubmitting(true);
		setError(null);
		const message = await props.onSubmit({
			name: name().trim(),
			slug: slug().trim(),
			description: description().trim(),
		});
		setSubmitting(false);
		setError(message);
	};

	return (
		<Card>
			<form
				class="stack"
				onSubmit={(e) => {
					run_task(handleSubmit(e), { component: "profile-list", action: "submit" });
				}}
			>
				<CardHeader>
					<CardTitle>{props.title}</CardTitle>
				</CardHeader>

				<CardContent class="stack">
					<FormField label="name" id={`${props.idPrefix}-name`}>
						<Input
							id={`${props.idPrefix}-name`}
							value={name()}
							onInput={(e) => {
								setName(e.currentTarget.value);
								if (props.autoSlug) setSlug(slug_of(e.currentTarget.value));
							}}
							placeholder="my public timeline"
						/>
					</FormField>

					<FormField label="slug" description="The profile's URL path." id={`${props.idPrefix}-slug`}>
						<Input
							id={`${props.idPrefix}-slug`}
							value={slug()}
							onInput={(e) => setSlug(e.currentTarget.value)}
							placeholder="my-public-timeline"
						/>
					</FormField>

					<FormField label="description (optional)" id={`${props.idPrefix}-description`}>
						<Input
							id={`${props.idPrefix}-description`}
							value={description()}
							onInput={(e) => setDescription(e.currentTarget.value)}
							placeholder="a brief description"
						/>
					</FormField>

					<Show when={error()}>{(message) => <ErrorDisplay class="text-sm" message={message()} />}</Show>
				</CardContent>

				<CardFooter class="row row-end">
					<Button variant="ghost" onClick={props.onCancel}>
						cancel
					</Button>
					<Button variant="primary" type="submit" loading={submitting()}>
						{props.submitLabel}
					</Button>
				</CardFooter>
			</form>
		</Card>
	);
}
