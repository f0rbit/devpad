import type { VersionInfo } from "@devpad/schema/blog/corpus";
import type {
	AccessKey,
	Category,
	CategoryCreate,
	Post,
	PostContent,
	PostCreate,
	PostListParams,
	PostsResponse,
	PostUpdate,
} from "@devpad/schema/blog/types";
import {
	type MediaConnection,
	type MediaConnectionCreated,
	MediaConnectionCreatedSchema,
	MediaConnectionsResponseSchema,
	type MediaConnectionStatus,
	MediaConnectionStatusSchema,
	type ProfileVisibility,
	ProfileVisibilitySchema,
	type SetRepoVisibilityInput,
	SetRepoVisibilitySchema,
} from "@devpad/schema/media/profiles";
import type { PlatformSettings } from "@devpad/schema/media/settings";
import {
	type ProfileStats,
	ProfileStatsSchema,
	type ProfileTimelineResponse,
	ProfileTimelineResponseSchema,
	type Timeline,
} from "@devpad/schema/media/timeline";
import {
	pipeline_analysis_template_list_wire,
	pipeline_analysis_template_wire,
	pipeline_dispatch_ledger_wire,
	pipeline_grant_list_wire,
	pipeline_grant_wire,
	pipeline_ingest_response_wire,
	pipeline_oidc_trust_list_wire,
	pipeline_oidc_trust_wire,
	pipeline_package_list_wire,
	pipeline_package_wire,
	pipeline_run_list_wire,
	pipeline_run_start_wire,
	pipeline_run_wire,
	pipeline_stage_event_list_wire,
	pipelines_dashboard_wire,
	pipelines_deleted_wire,
	pipelines_deny_wire,
	type PipelineDispatches,
	type PipelineGrantWire,
	type PipelineIngestResponseWire,
	type PipelinePackageWire,
	type PipelineRunStartWire,
	type PipelineRunWire,
	type PipelineStageEventWire,
	type PipelinesDashboardWire,
} from "@devpad/schema/pipelines";
import {
	file_upstream_response,
	inbox_digest_wire,
	inbox_dismissed_wire,
	inbox_list_wire,
	type FileUpstreamRequestInput,
	type FileUpstreamResponse,
	type InboxDigestWire,
	type InboxDismissedWire,
	type InboxListWire,
} from "@devpad/schema/inbox";
import {
	github_app_connect_wire,
	github_disconnect_wire,
	github_installation_list_wire,
	github_repo_sync_list_wire,
	github_sync_report_wire,
	type GithubAppConnect,
	type GithubDisconnect,
	type GithubInstallationSummary,
	type GithubRepoSyncRow,
	type GithubSyncReport,
} from "@devpad/schema/github";
import {
	type PulseErrorsResult,
	PulseErrorsResultSchema,
	type PulseEventsPage,
	PulseEventsPageSchema,
	type PulseLatencyResult,
	PulseLatencyResultSchema,
	type PulseLogsResult,
	PulseLogsResultSchema,
	type PulseSummary,
	PulseSummarySchema,
} from "@devpad/schema/pulse";
import type {
	AddFilterInput,
	CreateProfileInput,
	Profile,
	ProfileFilter,
	UpdateProfileInput,
} from "@devpad/schema/media/types";
import type {
	AnnotationThread,
	ApiKey,
	CompletedVia,
	CompletionPolicy,
	Document,
	GetConfigResult,
	Goal,
	HistoryAction,
	Hook,
	HookDelivery,
	HookDeliveryStatus,
	Milestone,
	PipelineAnalysisTemplate,
	PipelineOidcTrust,
	Project,
	SaveConfigRequest,
	Signoff,
	StageEventKind,
	TagWithTypedColor,
	Task,
	TaskLink,
	TaskRead,
	TaskWithDetails,
	TodoUpdate,
	UpsertProject,
	UpsertTag,
	UpsertTaskLink,
	UpsertTodo,
} from "@devpad/schema/types";
import type {
	AdvanceStageRequest,
	ApplyOp,
	ApplyRequest,
	ClaimRequest,
	CreateThreadRequest,
	DecideCheckpointRequest,
	DoneRequest,
	HookActionPublic,
	HookTrigger,
	InterfaceDiffClass,
	ProjectGraphResponse,
	ProjectViewLayoutInput,
	PushDocRequest,
	PushInterfaceReportRequest,
	RequestCheckpointRequest,
	ReviewItem,
	ThreadMarker,
	UpsertHook,
	UpstreamBlocker,
} from "@devpad/schema/validation";
import { project_graph_response } from "@devpad/schema/validation";

/** Wire shape returned by every hooks route — `secret_encrypted` never round-trips (see `packages/core/src/services/hooks/registry.ts`'s `PublicHook`). */
export type PublicHook = Omit<Hook, "action" | "trigger"> & { trigger: HookTrigger; action: HookActionPublic };

// v2.4 (task A4.1) — wire shapes the docs route returns; `content` mirrors
// `packages/core/src/services/docs/store.ts`'s `DocContent`/`DocVersionInfo`
// but is defined locally since `@devpad/api` doesn't depend on `@devpad/core`.
export type DocContent = { title: string; html: string };
export type DocVersionInfo = { version: string; parent: string | null; created_at: string; tags: string[] };
export type PullDocResponse = {
	document: Document;
	content: DocContent | null;
	threads: ThreadMarker[];
	orphaned: ThreadMarker[];
};
export type PushInterfaceReportResult = {
	document: Document;
	classification: InterfaceDiffClass;
	signoff: Signoff | null;
};

/**
 * Wire shapes of the pipelines orchestrator's dispatch ledger
 * (`GET /v1/runs/:id/dispatches`, #155) and event-ingest tick —
 * Zod-inferred from the single wire schema in
 * `@devpad/schema/pipelines` (verification-hardening 2.2).
 */
export type {
	PipelineDispatchEntryWire as PipelineDispatchEntry,
	PipelineDispatches,
	PipelineIngestTick,
	PipelineRunStartWire as PipelineRunStart,
	PipelinesDashboardWire as PipelinesDashboard,
} from "@devpad/schema/pipelines";

/** Filter for `client.pipelines.list` — mirrors the orchestrator's `GET /runs` query. */
type PipelinesListFilter = { package_id?: string; status?: string; limit?: number };

type FoldDiff =
	| { kind: "missing_row"; entity: "milestone" | "goal"; id: string }
	| {
			kind: "field_mismatch";
			entity: "milestone" | "goal";
			id: string;
			field: string;
			expected: unknown;
			actual: unknown;
	  }
	| {
			kind: "completion_mismatch";
			entity: "milestone" | "goal";
			id: string;
			expected_finished: boolean;
			actual_completed: boolean;
	  }
	| { kind: "ordering_violation"; entity: "milestone"; id: string; after_id: string };
type FoldVerifyReport = { milestone_count: number; goal_count: number; diffs: FoldDiff[]; clean: boolean };
type ReconcileCssReport = { scanned: number; reconciled: string[] };

type ReadyResponse = { items: TaskRead[]; next_cursor: string | null };
/** `rollups` is keyed by task id — see `packages/core/src/services/graph/rollup.ts`'s `RollupCounts`; a childless task is simply absent. */
export type RollupCounts = { direct_done: number; direct_total: number; subtree_done: number; subtree_total: number };
/** Keyed by task id — see `packages/core/src/services/graph/edge-summary.ts`'s `EdgeSummary`; single source of truth for the outline's row-level ⛓/ready/⚡/stale chips. */
export type EdgeSummary = {
	blocked_count: number;
	ready: boolean;
	hook: boolean;
	stale: boolean;
	/** devpad inbox (task 1.8, AD-19) — cross-project upstream blockers (see `UpstreamBlocker`). */
	upstream: UpstreamBlocker[];
};
type TreeResponse = {
	task: TaskRead;
	descendants: TaskRead[];
	rollups: Partial<Record<string, RollupCounts>>;
	edge_summary: Partial<Record<string, EdgeSummary>>;
};
type NearResponse = { links: TaskLink[]; tasks: TaskRead[]; rollups: Partial<Record<string, RollupCounts>> };
/** v2.4 (B2 critic carry-over) — the milestone lens's one batched read; see `packages/core/src/services/milestones.ts`'s `MilestoneLens`. */
export type MilestoneLensRow = {
	milestone: Milestone;
	completion_policy: CompletionPolicy;
	rollup: RollupCounts | undefined;
	edge: EdgeSummary | undefined;
	descendants: Task[];
};
export type MilestoneLensResponse = { rows: MilestoneLensRow[]; blocks: { src_id: string; dst_id: string }[] };
type ApplyOpResult = { op: ApplyOp["op"]; id: string };
export type ApplyResponse = { idempotency_key: string; results: ApplyOpResult[] };
export type BubbleStep = { task: Task; via: CompletedVia };
export type DoneResponse = { completed: Task; bubbled: BubbleStep[]; hooks_fired: string[] };
import { ApiError } from "./errors";
import { HTTP_STATUS } from "./error-handlers";
import { ApiClient as HttpClient, type FetchFn } from "./request";
import { type ApiResult, wrap } from "./result";
import { url_path } from "./url-path";

type TagWithCount = { tag: string; count: number };
type SanitizedToken = {
	id: string;
	name: string | null;
	note: string | null;
	enabled: boolean;
	created_at: string;
};
type CreatedToken = SanitizedToken & { token: string };
type AccessKeyCreate = { name: string; note?: string };
type AccessKeyUpdate = { name?: string; note?: string; enabled?: boolean };
type SessionUser = {
	id: string;
	name: string | null;
	email?: string | null;
	github_id: number | null;
	image_url?: string | null;
	task_view: "list" | "grid";
};
type SessionInfo = { id: string };
type ScanStatusUpdate = {
	id: number;
	actions: Record<string, string[]>;
	titles: Record<string, string>;
	approved: boolean;
};
// Minimal subset of GitHub's REST API repo/branch shapes — the full response
// types (`Endpoints[...]` from octokit) live in `@devpad/core`'s github
// service, which this package doesn't depend on. Only the fields the
// frontend actually reads are modelled here.
type GithubRepo = { name: string; full_name: string; private: boolean; default_branch: string };
type GithubBranch = { name: string; commit: { sha: string; message?: string } };
// The media-connections GitHub repo listing is a distinct, pre-normalised
// shape from `@devpad/core`'s connection service (not the raw octokit
// response `GithubRepo` above models) — field names genuinely differ
// (`is_private` vs `private`, no `default_branch`).
type MediaGithubRepo = {
	full_name: string;
	name: string;
	owner: string;
	is_private: boolean;
	pushed_at: string | null;
};

/**
 * Authentication mode for the API client
 */
export type AuthMode = "session" | "key" | "cookie";

/**
 * API client with Result-wrapped operations for clean error handling
 * All methods return ApiResult<T> types using @f0rbit/corpus Result
 */
export class ApiClient {
	private readonly clients;
	private readonly api_key_field: string;
	private readonly auth_mode_field: AuthMode;

	constructor(options: {
		base_url?: string;
		api_key?: string;
		auth_mode?: AuthMode;
		max_history_size?: number;
		credentials?: "include" | "omit" | "same-origin";
		default_headers?: Record<string, string>;
		custom_fetch?: FetchFn;
	}) {
		const base_url = options.base_url || "http://localhost:4321/api/v1";

		this.api_key_field = options.api_key ?? "";
		this.auth_mode_field =
			options.auth_mode ?? (options.api_key?.startsWith("jwt:") ? "session" : options.api_key ? "key" : "cookie");

		const clientOptions = {
			base_url,
			api_key: options.api_key,
			max_history_size: options.max_history_size,
			auth_mode: this.auth_mode_field,
			credentials: options.credentials,
			default_headers: options.default_headers,
			custom_fetch: options.custom_fetch,
		};

		const auth_base_url = base_url.replace(/\/v1\/?$/, "");

		this.clients = {
			auth: new HttpClient({ ...clientOptions, category: "auth" }),
			auth_root: new HttpClient({
				...clientOptions,
				base_url: auth_base_url,
				category: "auth",
			}),
			projects: new HttpClient({ ...clientOptions, category: "projects" }),
			tasks: new HttpClient({ ...clientOptions, category: "tasks" }),
			milestones: new HttpClient({ ...clientOptions, category: "milestones" }),
			goals: new HttpClient({ ...clientOptions, category: "goals" }),
			github: new HttpClient({ ...clientOptions, category: "github" }),
			inbox: new HttpClient({ ...clientOptions, category: "inbox" }),
			issues: new HttpClient({ ...clientOptions, category: "issues" }),
			tags: new HttpClient({ ...clientOptions, category: "tags" }),
			blog: new HttpClient({ ...clientOptions, category: "blog" }),
			media: new HttpClient({ ...clientOptions, category: "media" }),
			pulse: new HttpClient({ ...clientOptions, base_url: `${base_url}/pulse`, category: "pulse" }),
			pipelines: new HttpClient({ ...clientOptions, category: "pipelines" }),
			hooks: new HttpClient({ ...clientOptions, category: "hooks" }),
			docs: new HttpClient({ ...clientOptions, category: "docs" }),
			signoffs: new HttpClient({ ...clientOptions, category: "signoffs" }),
			reviews: new HttpClient({ ...clientOptions, category: "reviews" }),
			admin: new HttpClient({ ...clientOptions, category: "admin" }),
		} as const;
	}

	/**
	 * Auth namespace with Result-wrapped operations
	 */
	public readonly auth = {
		session: (): Promise<
			ApiResult<{ authenticated: boolean; user: SessionUser | null; session: SessionInfo | null; scope?: string }>
		> =>
			wrap(() =>
				this.clients.auth_root.get<{
					authenticated: boolean;
					user: SessionUser | null;
					session: SessionInfo | null;
					scope?: string;
				}>("/auth/session"),
			),

		keys: {
			list: (): Promise<ApiResult<ApiKey[]>> => wrap(() => this.clients.auth.get<ApiKey[]>("/keys")),

			create: (
				input?: string | { name?: string; scope?: "devpad" | "blog" | "media" | "pulse" | "all"; project_id?: string },
			): Promise<ApiResult<{ message: string; key: { key: ApiKey; raw_key: string } }>> => {
				const body = typeof input === "string" ? { name: input } : (input ?? {});
				return wrap(() =>
					this.clients.auth.post<{ message: string; key: { key: ApiKey; raw_key: string } }>("/keys", { body }),
				);
			},

			revoke: (key_id: string): Promise<ApiResult<{ message: string; success: boolean }>> =>
				wrap(() => this.clients.auth.delete<{ message: string; success: boolean }>(url_path`/keys/${key_id}`)),

			remove: (key_id: string): Promise<ApiResult<{ message: string; success: boolean }>> =>
				wrap(() => this.clients.auth.delete<{ message: string; success: boolean }>(url_path`/keys/${key_id}`)),
		},
	};

	/**
	 * Projects namespace with Result-wrapped operations
	 */
	public readonly projects = {
		/**
		 * List projects with optional filtering
		 */
		list: (filters?: { private?: boolean }): Promise<ApiResult<Project[]>> =>
			wrap(() => this.clients.projects.get<Project[]>(filters?.private === false ? "/projects/public" : "/projects")),

		/**
		 * Get project map
		 */
		map: async (filters?: { private?: boolean }): Promise<ApiResult<Record<string, Project>>> =>
			wrap(async () => {
				const result = await this.projects.list(filters);
				if (!result.ok) throw new Error(result.error.message);
				return result.value.reduce<Record<string, Project>>((acc, project) => {
					acc[project.id] = project;
					return acc;
				}, {});
			}),

		/**
		 * Get project by ID
		 */
		find: (id: string): Promise<ApiResult<Project | null>> =>
			wrap(() => this.clients.projects.get<Project | null>("/projects", { query: { id } })),

		/**
		 * Get project by name
		 */
		getByName: (name: string): Promise<ApiResult<Project>> =>
			wrap(() => this.clients.projects.get<Project>("/projects", { query: { name } })),

		/**
		 * Get project by ID (throws if not found)
		 */
		getById: (id: string): Promise<ApiResult<Project>> =>
			wrap(() => this.clients.projects.get<Project>("/projects", { query: { id } })),

		/**
		 * Create a new project
		 */
		create: (data: Omit<UpsertProject, "id">): Promise<ApiResult<Project>> =>
			wrap(() => this.clients.projects.patch<Project>("/projects", { body: data })),

		/**
		 * Update an existing project
		 */
		update: async (
			idOrData: string | UpsertProject,
			changes?: Partial<Omit<UpsertProject, "id" | "project_id">>,
		): Promise<ApiResult<Project>> =>
			wrap(async () => {
				// Handle backward compatibility: update(data)
				if (typeof idOrData === "object" && idOrData.id) {
					return this.clients.projects.patch<Project>("/projects", {
						body: idOrData,
					});
				}

				// Handle new clean interface: update(id, changes)
				const id = typeof idOrData === "string" ? idOrData : (idOrData.id ?? "");
				if (!changes) {
					throw new Error("Changes parameter required for update");
				}

				// Fetch the existing project to get current values
				const result = await this.projects.find(id);
				if (!result.ok) throw new Error(result.error.message);
				if (!result.value) throw new Error(`Project with id ${id} not found`);

				const project = result.value;

				// Merge changes with existing project data
				const updateData: UpsertProject = {
					id: project.id,
					project_id: project.project_id,
					owner_id: project.owner_id,
					name: project.name,
					description: project.description,
					specification: project.specification,
					repo_url: project.repo_url,
					repo_id: project.repo_id,
					icon_url: project.icon_url,
					status: project.status,
					deleted: project.deleted,
					link_url: project.link_url,
					link_text: project.link_text,
					visibility: project.visibility,
					current_version: project.current_version,
					...changes,
				};

				return this.clients.projects.patch<Project>("/projects", {
					body: updateData,
				});
			}),

		/**
		 * Project configuration operations
		 */
		config: {
			/**
			 * Get project configuration
			 */
			load: (project_id: string): Promise<ApiResult<GetConfigResult>> =>
				wrap(() =>
					this.clients.projects.get<GetConfigResult>("/projects/config", {
						query: { project_id },
					}),
				),

			/**
			 * Save project configuration
			 */
			save: (request: SaveConfigRequest): Promise<ApiResult<void>> =>
				wrap(() =>
					this.clients.projects.patch("/projects/save_config", {
						body: request,
					}),
				),
		},

		/**
		 * Scanning operations
		 */
		scan: {
			/**
			 * Initiate a repository scan (returns stream)
			 */
			initiate: async (project_id: string): Promise<ReadableStream<string>> => {
				const response = await fetch(`${this.clients.projects.url()}/projects/scan?project_id=${project_id}`, {
					method: "POST",
					headers: this.clients.projects.headers(),
				});

				if (!response.body) {
					throw new Error("No response body");
				}

				const stream = response.body.pipeThrough(new TextDecoderStream());
				return stream;
			},

			/**
			 * Get pending scan updates for a project
			 */
			updates: (project_id: string): Promise<ApiResult<TodoUpdate[]>> =>
				wrap(() =>
					this.clients.projects
						.get<{
							updates: TodoUpdate[];
						}>("/projects/updates", { query: { project_id } })
						.then((response) => response.updates),
				),

			/**
			 * Process scan results
			 */
			update: (project_id: string, data: ScanStatusUpdate): Promise<ApiResult<void>> =>
				wrap(() =>
					this.clients.projects.post("/projects/scan_status", {
						query: { project_id },
						body: data,
					}),
				),
		},

		/**
		 * Get project history
		 */
		history: (project_id: string): Promise<ApiResult<HistoryAction[]>> =>
			wrap(() => this.clients.projects.get<HistoryAction[]>(url_path`/projects/${project_id}/history`)),

		/**
		 * Legacy methods (keeping for compatibility)
		 */
		upsert: (data: UpsertProject): Promise<ApiResult<Project>> =>
			wrap(() => this.clients.projects.patch<Project>("/projects", { body: data })),

		/**
		 * Fetch project specification from GitHub
		 */
		specification: (project_id: string): Promise<ApiResult<string>> =>
			wrap(() =>
				this.clients.projects.get<string>("/projects/fetch_spec", {
					query: { project_id },
				}),
			),

		/**
		 * Delete project (soft delete)
		 */
		deleteProject: (project: Project): Promise<ApiResult<void>> =>
			wrap(() =>
				this.clients.projects.patch("/projects", {
					body: { ...project, deleted: true },
				}),
			),

		/**
		 * Whole-project graph read (v2.5, canvas home task P2.2) — every task
		 * in the project (fold kinds included), every in-project task_link,
		 * and batched rollups. Backs the canvas' spatial view of the project.
		 * devpad inbox (AD-19, task 1.7) — Zod-parsed: every task carries
		 * `issue` + `locked_fields` (`project_graph_task`), mirroring the
		 * route's own server-side validation of the same schema.
		 */
		graph: (project_id: string): Promise<ApiResult<ProjectGraphResponse>> =>
			wrap(async () =>
				project_graph_response.parse(await this.clients.projects.get<unknown>(url_path`/projects/${project_id}/graph`)),
			),

		/**
		 * Canvas view-state (v2.5, task P3.1) — pinned node positions.
		 * Last-write-wins; `putViewState` always sends the full layout.
		 */
		getViewState: (project_id: string): Promise<ApiResult<ProjectViewLayoutInput>> =>
			wrap(() => this.clients.projects.get<ProjectViewLayoutInput>(url_path`/projects/${project_id}/view-state`)),

		putViewState: (project_id: string, layout: ProjectViewLayoutInput): Promise<ApiResult<ProjectViewLayoutInput>> =>
			wrap(() =>
				this.clients.projects.put<ProjectViewLayoutInput>(url_path`/projects/${project_id}/view-state`, {
					body: layout,
				}),
			),
	};

	/**
	 * Milestones namespace with Result-wrapped operations
	 */
	public readonly milestones = {
		/**
		 * List milestones for authenticated user
		 */
		list: (): Promise<ApiResult<Milestone[]>> => wrap(() => this.clients.milestones.get<Milestone[]>("/milestones")),

		/**
		 * Get milestones by project ID
		 */
		getByProject: (project_id: string): Promise<ApiResult<Milestone[]>> =>
			wrap(() => this.clients.milestones.get<Milestone[]>(url_path`/projects/${project_id}/milestones`)),

		/**
		 * v2.4 (B2 critic carry-over) — the milestone lens's one batched read:
		 * rollups/edge-summaries computed once across every milestone's
		 * combined subtree, plus the real `blocks` edges between milestones for
		 * the lens's sequencing arrows. Replaces N `tasks.tree()` calls.
		 */
		lens: (project_id: string, depth?: number): Promise<ApiResult<MilestoneLensResponse>> =>
			wrap(() =>
				this.clients.milestones.get<MilestoneLensResponse>(url_path`/projects/${project_id}/milestones/lens`, {
					query: depth ? { depth: String(depth) } : {},
				}),
			),

		/**
		 * Get milestone by ID
		 */
		find: (id: string): Promise<ApiResult<Milestone | null>> =>
			wrap(async () => {
				try {
					return await this.clients.milestones.get<Milestone>(url_path`/milestones/${id}`);
				} catch (error) {
					// A missing milestone IS the "null" answer; anything else
					// (network, auth, server) must surface as an ApiResult error
					// instead of masquerading as "not found".
					if (error instanceof ApiError && error.statusCode === HTTP_STATUS.NOT_FOUND) return null;
					throw error;
				}
			}),

		/**
		 * Create new milestone
		 */
		create: (data: {
			project_id: string;
			name: string;
			description?: string | null;
			target_time?: string | null;
			target_version?: string | null;
			finished_at?: string | null;
		}): Promise<ApiResult<Milestone>> =>
			wrap(() => this.clients.milestones.post<Milestone>("/milestones", { body: data })),

		/**
		 * Update milestone
		 */
		update: async (
			id: string,
			data: {
				name?: string;
				description?: string | null;
				target_time?: string | null;
				target_version?: string | null;
				finished_at?: string | null;
			},
		): Promise<ApiResult<Milestone>> =>
			wrap(async () => {
				// Fetch the existing milestone to get required fields
				const result = await this.milestones.find(id);
				if (!result.ok) throw new Error(result.error.message);
				if (!result.value) throw new Error(`Milestone with id ${id} not found`);

				const milestone = result.value;

				// Merge changes with existing milestone data
				const updateData = {
					id: milestone.id,
					project_id: milestone.project_id,
					name: data.name ?? milestone.name,
					description: data.description ?? milestone.description,
					target_time: data.target_time ?? milestone.target_time,
					target_version: data.target_version ?? milestone.target_version,
					finished_at: data.finished_at !== undefined ? data.finished_at : milestone.finished_at,
				};

				return this.clients.milestones.patch<Milestone>(url_path`/milestones/${id}`, {
					body: updateData,
				});
			}),

		/**
		 * Delete milestone (soft delete)
		 */
		delete: (id: string): Promise<ApiResult<{ success: boolean; message: string }>> =>
			wrap(() => this.clients.milestones.delete<{ success: boolean; message: string }>(url_path`/milestones/${id}`)),

		/**
		 * Get goals for a milestone
		 */
		goals: (id: string): Promise<ApiResult<Goal[]>> =>
			wrap(() => this.clients.milestones.get<Goal[]>(url_path`/milestones/${id}/goals`)),
	};

	/**
	 * Hooks namespace (task A3.2) — automation registry + delivery ledger.
	 * Webhook secrets are write-only: `secret_encrypted` never round-trips.
	 */
	public readonly hooks = {
		list: (project_id: string): Promise<ApiResult<PublicHook[]>> =>
			wrap(() => this.clients.hooks.get<PublicHook[]>("/hooks", { query: { project_id } })),

		upsert: (data: UpsertHook): Promise<ApiResult<PublicHook>> =>
			wrap(() =>
				data.id
					? this.clients.hooks.patch<PublicHook>(url_path`/hooks/${data.id}`, { body: data })
					: this.clients.hooks.post<PublicHook>("/hooks", { body: data }),
			),

		delete: (id: string): Promise<ApiResult<{ success: boolean }>> =>
			wrap(() => this.clients.hooks.delete<{ success: boolean }>(url_path`/hooks/${id}`)),

		/** v2.4 (B3.4) — settings panel enable/disable toggle; never touches trigger/action (see registry.ts's `set_hook_enabled`). */
		setEnabled: (id: string, enabled: boolean): Promise<ApiResult<PublicHook>> =>
			wrap(() => this.clients.hooks.patch<PublicHook>(url_path`/hooks/${id}/enabled`, { body: { enabled } })),

		deliveries: (id: string, status?: HookDeliveryStatus): Promise<ApiResult<HookDelivery[]>> =>
			wrap(() =>
				this.clients.hooks.get<HookDelivery[]>(url_path`/hooks/${id}/deliveries`, status ? { query: { status } } : {}),
			),
	};

	/**
	 * Goals namespace with Result-wrapped operations
	 */
	public readonly goals = {
		/**
		 * List goals for authenticated user
		 */
		list: (): Promise<ApiResult<Goal[]>> => wrap(() => this.clients.goals.get<Goal[]>("/goals")),

		/**
		 * Get goal by ID
		 */
		find: (id: string): Promise<ApiResult<Goal | null>> =>
			wrap(() => this.clients.goals.get<Goal | null>(url_path`/goals/${id}`)),

		/**
		 * Create new goal
		 */
		create: (data: {
			milestone_id: string;
			name: string;
			description?: string | null;
			target_time?: string | null;
			finished_at?: string | null;
		}): Promise<ApiResult<Goal>> => wrap(() => this.clients.goals.post<Goal>("/goals", { body: data })),

		/**
		 * Update goal
		 */
		update: async (
			id: string,
			data: { name?: string; description?: string | null; target_time?: string | null; finished_at?: string | null },
		): Promise<ApiResult<Goal>> =>
			wrap(async () => {
				// Fetch the existing goal to get required fields
				const result = await this.goals.find(id);
				if (!result.ok) throw new Error(result.error.message);
				if (!result.value) throw new Error(`Goal with id ${id} not found`);

				const goal = result.value;

				// Merge changes with existing goal data
				const updateData = {
					id: goal.id,
					milestone_id: goal.milestone_id,
					name: data.name ?? goal.name,
					description: data.description ?? goal.description,
					target_time: data.target_time ?? goal.target_time,
					finished_at: data.finished_at !== undefined ? data.finished_at : goal.finished_at,
				};

				return this.clients.goals.patch<Goal>(url_path`/goals/${id}`, {
					body: updateData,
				});
			}),

		/**
		 * Delete goal (soft delete)
		 */
		delete: (id: string): Promise<ApiResult<{ success: boolean; message: string }>> =>
			wrap(() => this.clients.goals.delete<{ success: boolean; message: string }>(url_path`/goals/${id}`)),
	};

	/**
	 * Tasks namespace with Result-wrapped operations
	 */
	public readonly tasks = {
		/**
		 * List tasks with optional filtering
		 */
		list: (filters?: { project_id?: string; tag_id?: string }): Promise<ApiResult<TaskWithDetails[]>> =>
			wrap(() => {
				const query: Record<string, string> = {};
				if (filters?.project_id) query.project = filters.project_id;
				if (filters?.tag_id) query.tag = filters.tag_id;
				return this.clients.tasks.get<TaskWithDetails[]>("/tasks", Object.keys(query).length > 0 ? { query } : {});
			}),

		/**
		 * Get task by ID
		 */
		find: (id: string): Promise<ApiResult<TaskWithDetails | null>> =>
			wrap(() => this.clients.tasks.get<TaskWithDetails | null>("/tasks", { query: { id } })),

		/**
		 * Get tasks by project ID
		 */
		getByProject: (project_id: string): Promise<ApiResult<TaskWithDetails[]>> =>
			wrap(() =>
				this.clients.tasks.get<TaskWithDetails[]>(`/tasks`, {
					query: { project: project_id },
				}),
			),

		/**
		 * Create a new task
		 */
		create: (data: Omit<UpsertTodo, "id"> & { tags?: UpsertTag[] }): Promise<ApiResult<TaskWithDetails>> =>
			wrap(() => this.clients.tasks.patch<TaskWithDetails>("/tasks", { body: data })),

		/**
		 * Update an existing task
		 */
		update: async (
			id: string,
			changes: Partial<Omit<UpsertTodo, "id">> & { tags?: UpsertTag[] },
		): Promise<ApiResult<TaskWithDetails>> =>
			wrap(async () => {
				// Fetch existing task to merge changes
				const result = await this.tasks.find(id);
				if (!result.ok) throw new Error(result.error.message);
				if (!result.value) throw new Error(`Task with id ${id} not found`);

				const task = result.value;

				const updateData = {
					id,
					title: task.task.title,
					summary: task.task.summary,
					description: task.task.description,
					progress: task.task.progress,
					visibility: task.task.visibility,
					start_time: task.task.start_time,
					end_time: task.task.end_time,
					priority: task.task.priority,
					owner_id: task.task.owner_id,
					project_id: task.task.project_id,
					...changes,
				};

				return this.clients.tasks.patch<TaskWithDetails>("/tasks", {
					body: updateData,
				});
			}),

		/**
		 * Upsert task (create or update)
		 */
		upsert: (data: UpsertTodo & { tags?: UpsertTag[] }): Promise<ApiResult<TaskWithDetails>> =>
			wrap(() => this.clients.tasks.patch<TaskWithDetails>("/tasks", { body: data })),

		/**
		 * Save tags for tasks
		 */
		saveTags: (data: UpsertTag[]): Promise<ApiResult<void>> =>
			wrap(() => this.clients.tasks.patch("/tasks/save_tags", { body: data })),

		/**
		 * Delete task (soft delete)
		 */
		deleteTask: (id: string, options: { force?: boolean } = {}): Promise<ApiResult<{ success: boolean }>> =>
			wrap(() =>
				this.clients.tasks.delete<{ success: boolean }>(
					url_path`/tasks/${id}`,
					options.force ? { query: { force: "true" } } : {},
				),
			),

		/**
		 * Task history operations
		 */
		history: {
			/**
			 * Get task history by task ID
			 */
			get: (task_id: string): Promise<ApiResult<HistoryAction[]>> =>
				wrap(() => this.clients.tasks.get<HistoryAction[]>(url_path`/tasks/history/${task_id}`)),
		},

		/**
		 * Ready-to-work tasks: not completed, not blocked by an incomplete
		 * `blocks` edge, no incomplete children, start_time null-or-passed.
		 */
		ready: (filters?: { project_id?: string; limit?: number; cursor?: string }): Promise<ApiResult<ReadyResponse>> =>
			wrap(() => {
				const query: Record<string, string> = {};
				if (filters?.project_id) query.project = filters.project_id;
				if (filters?.limit) query.limit = String(filters.limit);
				if (filters?.cursor) query.cursor = filters.cursor;
				return this.clients.tasks.get<ReadyResponse>("/tasks/ready", Object.keys(query).length > 0 ? { query } : {});
			}),

		/** Bounded descendant subtree of a task. */
		tree: (id: string, depth?: number): Promise<ApiResult<TreeResponse>> =>
			wrap(() =>
				this.clients.tasks.get<TreeResponse>(
					url_path`/tasks/${id}/tree`,
					depth ? { query: { depth: String(depth) } } : {},
				),
			),

		/** Link neighborhood around a task (default depth 2, capped server-side at 3 — the graph lens' 1/2/3 toggle), including backlinks. */
		near: (id: string, depth?: number): Promise<ApiResult<NearResponse>> =>
			wrap(() =>
				this.clients.tasks.get<NearResponse>(
					url_path`/tasks/${id}/near`,
					depth ? { query: { depth: String(depth) } } : {},
				),
			),

		/** Immediate-parent-first ancestor chain — feeds the outline's zoom breadcrumbs. */
		ancestors: (id: string): Promise<ApiResult<Task[]>> =>
			wrap(() => this.clients.tasks.get<Task[]>(url_path`/tasks/${id}/ancestors`)),

		/** Atomic claim: sets claimed_by/claimed_at + IN_PROGRESS, guarded on claimed_by IS NULL and base_rev. */
		claim: (id: string, data: ClaimRequest): Promise<ApiResult<Task>> =>
			wrap(() => this.clients.tasks.post<Task>(url_path`/tasks/${id}/claim`, { body: data })),

		/**
		 * Completes a task through the single completion entrypoint
		 * (CompletionEngine) — the response's `bubbled` chain is the ordered
		 * list of ancestors an auto_children cascade also completed, exactly
		 * what a ripple animation would replay. `hooks_fired` is a placeholder
		 * until phase A3.
		 */
		done: (id: string, data: DoneRequest): Promise<ApiResult<DoneResponse>> =>
			wrap(() => this.clients.tasks.post<DoneResponse>(url_path`/tasks/${id}/done`, { body: data })),

		/**
		 * Policy-only reopen (v2.4 B2) — the server (`SqlCompletionEngine.reopen`)
		 * is the sole enforcement point: a task whose `completed_via` isn't
		 * `'policy'` 409s. No request body — the actor comes from the caller's
		 * own auth channel.
		 */
		reopen: (id: string): Promise<ApiResult<{ reopened: Task }>> =>
			wrap(() => this.clients.tasks.post<{ reopened: Task }>(url_path`/tasks/${id}/reopen`)),

		/**
		 * SDLC stage transition (v2.4, task A4.5) — gently enforced: a gated
		 * hop missing its checkpoint 409s naming what's missing; `override:
		 * true` always succeeds but audits.
		 */
		advanceStage: (id: string, data: AdvanceStageRequest): Promise<ApiResult<Task>> =>
			wrap(() => this.clients.tasks.post<Task>(url_path`/tasks/${id}/stage`, { body: data })),

		/** Create a typed edge between two tasks (or a task and an external ref). */
		link: (data: UpsertTaskLink): Promise<ApiResult<TaskLink>> =>
			wrap(() => this.clients.tasks.post<TaskLink>("/tasks/link", { body: data })),

		/** Remove a typed edge by its own id. */
		unlink: (link_id: string): Promise<ApiResult<{ success: boolean }>> =>
			wrap(() => this.clients.tasks.delete<{ success: boolean }>(url_path`/tasks/link/${link_id}`)),

		/**
		 * Batch apply — create/update/reparent/link/unlink/claim/complete in one
		 * atomic call, with `$0`/`$1`… temp handles for subtree creation.
		 * Replaying the same `idempotency_key` returns the stored response
		 * verbatim rather than re-executing.
		 */
		apply: (data: ApplyRequest): Promise<ApiResult<ApplyResponse>> =>
			wrap(() => this.clients.tasks.post<ApplyResponse>("/tasks/apply", { body: data })),
	};

	/**
	 * Tags namespace with Result-wrapped operations
	 */
	public readonly tags = {
		/**
		 * List tags for authenticated user
		 */
		list: (): Promise<ApiResult<TagWithTypedColor[]>> =>
			wrap(() => this.clients.tags.get<TagWithTypedColor[]>("/tags")),
	};

	/**
	 * Docs namespace (v2.4, task A4.1) — corpus-backed doc store. `push`
	 * creates a new document (omit `document_id`) or a new version on an
	 * existing one; content is sanitized server-side before it ever reaches
	 * corpus.
	 */
	public readonly docs = {
		list: (filters: { project_id: string; task_id?: string }): Promise<ApiResult<Document[]>> =>
			wrap(() => {
				const query: Record<string, string> = { project_id: filters.project_id };
				if (filters.task_id) query.task_id = filters.task_id;
				return this.clients.docs.get<Document[]>("/docs", { query });
			}),

		push: (data: PushDocRequest): Promise<ApiResult<Document>> =>
			wrap(() => this.clients.docs.post<Document>("/docs", { body: data })),

		/** Pulls a document's content at `version` (default: head). `content` is null for a document that's never been pushed to. */
		pull: (id: string, version?: string): Promise<ApiResult<PullDocResponse>> =>
			wrap(() => this.clients.docs.get<PullDocResponse>(url_path`/docs/${id}`, version ? { query: { version } } : {})),

		/** Full version history, newest first — the lineage walk. */
		versions: (id: string): Promise<ApiResult<DocVersionInfo[]>> =>
			wrap(() => this.clients.docs.get<DocVersionInfo[]>(url_path`/docs/${id}/versions`)),

		/**
		 * v2.4 (B3.1) — the DocViewer's sandboxed-iframe `src`: a standalone
		 * HTML document with its own CSP (defense in depth over
		 * sanitize-on-push), never a JSON payload injected into the main app's
		 * DOM. Not a `fetch` call — the browser navigates the iframe here
		 * directly, carrying the same session cookie as any same-origin nav.
		 */
		renderUrl: (id: string, version?: string): string => {
			const query = version ? `?version=${encodeURIComponent(version)}` : "";
			return `${this.clients.docs.url()}/docs/${id}/render${query}`;
		},

		/**
		 * Annotation engine (task A4.2) — markers-in-doc threads. Every
		 * mutation pushes a new corpus version; the doc itself is the thread
		 * history (locked decision 3).
		 */
		createThread: (document_id: string, data: CreateThreadRequest): Promise<ApiResult<Document>> =>
			wrap(() => this.clients.docs.post<Document>(url_path`/docs/${document_id}/threads`, { body: data })),

		replyThread: (document_id: string, thread_id: string, body: string): Promise<ApiResult<Document>> =>
			wrap(() =>
				this.clients.docs.post<Document>(url_path`/docs/${document_id}/threads/${thread_id}/reply`, { body: { body } }),
			),

		resolveThread: (document_id: string, thread_id: string): Promise<ApiResult<Document>> =>
			wrap(() => this.clients.docs.post<Document>(url_path`/docs/${document_id}/threads/${thread_id}/resolve`, {})),

		toggleBlocking: (document_id: string, thread_id: string, blocking: boolean): Promise<ApiResult<Document>> =>
			wrap(() =>
				this.clients.docs.post<Document>(url_path`/docs/${document_id}/threads/${thread_id}/blocking`, {
					body: { blocking },
				}),
			),

		/** Pending annotation threads (anything not `resolved`) — scope to one document, or every document in a project. */
		unresolved: (filters: { project_id?: string; document_id?: string }): Promise<ApiResult<AnnotationThread[]>> =>
			wrap(() => {
				const query: Record<string, string> = {};
				if (filters.project_id) query.project_id = filters.project_id;
				if (filters.document_id) query.document_id = filters.document_id;
				return this.clients.docs.get<AnnotationThread[]>("/docs/annotations/unresolved", { query });
			}),

		/**
		 * Interface report v1 (task A4.4). `push` submits already-normalized
		 * declaration text; the server independently recomputes the
		 * additive-vs-breaking classification against its own stored previous
		 * content and auto-approves additive diffs against an approved base.
		 */
		pushInterfaceReport: (data: PushInterfaceReportRequest): Promise<ApiResult<PushInterfaceReportResult>> =>
			wrap(() => this.clients.docs.post<PushInterfaceReportResult>("/docs/interface", { body: data })),

		interfaceStatus: (filters: {
			project_id: string;
			task_id?: string;
			title: string;
		}): Promise<ApiResult<{ document_id: string | null; approved_content_hash: string | null }>> =>
			wrap(() => {
				const query: Record<string, string> = { project_id: filters.project_id, title: filters.title };
				if (filters.task_id) query.task_id = filters.task_id;
				return this.clients.docs.get<{ document_id: string | null; approved_content_hash: string | null }>(
					"/docs/interface/status",
					{ query },
				);
			}),
	};

	/**
	 * Signoffs namespace (v2.4, task A4.3) — the generalized human-approval
	 * ledger. `decide` is human-only; an api-channel key gets 403.
	 */
	public readonly signoffs = {
		request: (data: RequestCheckpointRequest): Promise<ApiResult<{ signoff: Signoff; task_id: string }>> =>
			wrap(() => this.clients.signoffs.post<{ signoff: Signoff; task_id: string }>("/signoffs", { body: data })),

		find: (id: string): Promise<ApiResult<Signoff>> =>
			wrap(() => this.clients.signoffs.get<Signoff>(url_path`/signoffs/${id}`)),

		/** v2.4 (B3) — the pending (undecided) signoff for a subject+checkpoint, or `null` if none has been requested yet. */
		findPending: (filters: {
			subject_kind: "doc_version" | "stage";
			subject_id: string;
			checkpoint: "plan" | "types" | "design";
		}): Promise<ApiResult<Signoff | null>> =>
			wrap(() => this.clients.signoffs.get<Signoff | null>("/signoffs", { query: filters })),

		decide: (id: string, data: DecideCheckpointRequest): Promise<ApiResult<Signoff>> =>
			wrap(() => this.clients.signoffs.post<Signoff>(url_path`/signoffs/${id}/decide`, { body: data })),
	};

	/**
	 * Reviews namespace (v2.4, task A4.6) — the human's queue: one typed
	 * aggregate across pending signoffs, open blocking annotation threads,
	 * pending pipeline manual gates, and pending scanner diffs.
	 */
	public readonly reviews = {
		pending: (): Promise<ApiResult<{ items: ReviewItem[] }>> =>
			wrap(() => this.clients.reviews.get<{ items: ReviewItem[] }>("/reviews/pending")),
	};

	/**
	 * GitHub namespace with Result-wrapped operations
	 */
	public readonly github = {
		/**
		 * List repositories for authenticated user
		 */
		repos: (): Promise<ApiResult<GithubRepo[]>> => wrap(() => this.clients.github.get<GithubRepo[]>("/repos")),

		/**
		 * List branches for a GitHub repository
		 */
		branches: (owner: string, repo: string): Promise<ApiResult<GithubBranch[]>> =>
			wrap(() => this.clients.github.get<GithubBranch[]>(url_path`/repos/${owner}/${repo}/branches`)),

		/**
		 * devpad-inbox (task 1.5) — the GitHub App connect URL for the signed-in
		 * BROWSER user. `install_url` carries the signed state; the response
		 * sets the nonce cookie that the claim callback verifies. Needs a
		 * browser session (cookie auth) — an API key is rejected with 401
		 * `session_required` because connect proves a human identity.
		 */
		app: (): Promise<ApiResult<GithubAppConnect>> =>
			wrap(async () => github_app_connect_wire.parse(await this.clients.github.get<unknown>("/github/app"))),

		installations: {
			/**
			 * The caller's claimed GitHub App installations with their
			 * repo/mapped/unmapped counts (AD-19).
			 */
			list: (): Promise<ApiResult<GithubInstallationSummary[]>> =>
				wrap(async () =>
					github_installation_list_wire.parse(await this.clients.github.get<unknown>("/github/installations")),
				),

			/**
			 * One installation's repos with their mapped project and open-issue
			 * count. Foreign or unknown ids are an indistinguishable 404.
			 */
			repos: (installation_id: number): Promise<ApiResult<GithubRepoSyncRow[]>> =>
				wrap(async () =>
					github_repo_sync_list_wire.parse(
						await this.clients.github.get<unknown>(url_path`/github/installations/${String(installation_id)}/repos`),
					),
				),

			/**
			 * Devpad-side disconnect: unclaims the installation and detaches its
			 * mirrors. The real uninstall happens on GitHub — `uninstall_url`
			 * says where. Foreign or unknown ids are an indistinguishable 404.
			 */
			disconnect: (installation_id: number): Promise<ApiResult<GithubDisconnect>> =>
				wrap(async () =>
					github_disconnect_wire.parse(
						await this.clients.github.delete<unknown>(url_path`/github/installations/${String(installation_id)}`),
					),
				),
		},

		/**
		 * Force an immediate reconcile of one repo (AD-9's manual trigger).
		 */
		sync: (repo_id: number): Promise<ApiResult<GithubSyncReport>> =>
			wrap(async () =>
				github_sync_report_wire.parse(
					await this.clients.github.post<unknown>(url_path`/github/repos/${String(repo_id)}/sync`, { body: {} }),
				),
			),
	};

	/**
	 * Issues namespace — devpad-inbox (task 2.5, AD-14) upstream filing.
	 */
	public readonly issues = {
		/**
		 * File an upstream issue through the caller's installed GitHub App
		 * (`POST /v1/issues/file-upstream`), mirror it into devpad and block
		 * the consumer. The response is the wire union — `filed`, `attached`,
		 * `filed_unlinked` and `duplicates` (a 200 answer, not an error) are
		 * all Zod-parsed with `file_upstream_response`. The typed
		 * `repo_not_installed` 404 carries `{ repo, install_url }` in
		 * `error.details` (`file_upstream_error_wire`), which the CLI's
		 * exit-3 path parses.
		 */
		fileUpstream: (input: FileUpstreamRequestInput): Promise<ApiResult<FileUpstreamResponse>> =>
			wrap(async () =>
				file_upstream_response.parse(await this.clients.issues.post<unknown>("/issues/file-upstream", { body: input })),
			),
	};

	/**
	 * Inbox namespace — devpad-inbox (task 3.1, AD-11). Every response is
	 * Zod-parsed with the `@devpad/schema/inbox` wire schemas, so a
	 * contract-violating body is an ApiResult error, never a typed lie.
	 */
	public readonly inbox = {
		/**
		 * One page of the caller's inbox. Pass the previous `cursor` for a
		 * delta; omit it (or pass null) for the full current set — the answer
		 * says which one happened via `reset`. Store `cursor` either way.
		 */
		list: (cursor?: number | null): Promise<ApiResult<InboxListWire>> =>
			wrap(async () => {
				const query: Record<string, string> = { include: "reviews" };
				if (cursor !== null && cursor !== undefined) query.cursor = String(cursor);
				return inbox_list_wire.parse(await this.clients.inbox.get<unknown>("/inbox", { query }));
			}),

		/**
		 * Dismiss an item by its stable key. Idempotent — the server upserts
		 * and always answers `{ ok: true, key }`.
		 */
		dismiss: (key: string): Promise<ApiResult<InboxDismissedWire>> =>
			wrap(async () =>
				inbox_dismissed_wire.parse(await this.clients.inbox.post<unknown>("/inbox/dismiss", { body: { key } })),
			),

		/** The digest groups: unblocked, needs_you, unreleased, stale, unmapped_repos, reviews. */
		digest: (): Promise<ApiResult<InboxDigestWire>> =>
			wrap(async () =>
				inbox_digest_wire.parse(
					await this.clients.inbox.get<unknown>("/inbox/digest", { query: { include: "reviews" } }),
				),
			),
	};

	public readonly blog = {
		posts: {
			list: (params?: Partial<PostListParams>): Promise<ApiResult<PostsResponse>> =>
				wrap(() => {
					const query: Record<string, string> = {};
					if (params?.category) query.category = params.category;
					if (params?.tag) query.tag = params.tag;
					if (params?.project) query.project = params.project;
					if (params?.status) query.status = params.status;
					if (params?.archived !== undefined) query.archived = String(params.archived);
					if (params?.limit) query.limit = String(params.limit);
					if (params?.offset !== undefined) query.offset = String(params.offset);
					if (params?.sort) query.sort = params.sort;
					return this.clients.blog.get<PostsResponse>("/blog/posts", Object.keys(query).length ? { query } : {});
				}),

			getBySlug: (slug: string): Promise<ApiResult<Post>> =>
				wrap(() => this.clients.blog.get<Post>(url_path`/blog/posts/${slug}`)),

			create: (data: PostCreate): Promise<ApiResult<Post>> =>
				wrap(() => this.clients.blog.post<Post>("/blog/posts", { body: data })),

			update: (uuid: string, data: PostUpdate): Promise<ApiResult<Post>> =>
				wrap(() => this.clients.blog.put<Post>(url_path`/blog/posts/${uuid}`, { body: data })),

			delete: (uuid: string): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() => this.clients.blog.delete<{ success: boolean }>(url_path`/blog/posts/${uuid}`)),

			versions: (uuid: string): Promise<ApiResult<{ versions: VersionInfo[] }>> =>
				wrap(() => this.clients.blog.get<{ versions: VersionInfo[] }>(url_path`/blog/posts/${uuid}/versions`)),

			version: (uuid: string, hash: string): Promise<ApiResult<PostContent>> =>
				wrap(() => this.clients.blog.get<PostContent>(url_path`/blog/posts/${uuid}/version/${hash}`)),

			restore: (uuid: string, hash: string): Promise<ApiResult<Post>> =>
				wrap(() => this.clients.blog.post<Post>(url_path`/blog/posts/${uuid}/restore/${hash}`)),
		},

		tags: {
			list: (): Promise<ApiResult<{ tags: TagWithCount[] }>> =>
				wrap(() => this.clients.blog.get<{ tags: TagWithCount[] }>("/blog/tags")),

			getForPost: (uuid: string): Promise<ApiResult<{ tags: string[] }>> =>
				wrap(() => this.clients.blog.get<{ tags: string[] }>(url_path`/blog/tags/posts/${uuid}/tags`)),

			setForPost: (uuid: string, tags: string[]): Promise<ApiResult<{ tags: string[] }>> =>
				wrap(() =>
					this.clients.blog.put<{ tags: string[] }>(url_path`/blog/tags/posts/${uuid}/tags`, { body: { tags } }),
				),

			addToPost: (uuid: string, tags: string[]): Promise<ApiResult<{ tags: string[] }>> =>
				wrap(() =>
					this.clients.blog.post<{ tags: string[] }>(url_path`/blog/tags/posts/${uuid}/tags`, { body: { tags } }),
				),

			removeFromPost: (uuid: string, tag: string): Promise<ApiResult<void>> =>
				wrap(() => this.clients.blog.delete(url_path`/blog/tags/posts/${uuid}/tags/${tag}`)),
		},

		categories: {
			tree: (): Promise<ApiResult<{ categories: Category[] }>> =>
				wrap(() => this.clients.blog.get<{ categories: Category[] }>("/blog/categories")),

			create: (data: CategoryCreate): Promise<ApiResult<Category>> =>
				wrap(() => this.clients.blog.post<Category>("/blog/categories", { body: data })),

			update: (name: string, data: { name: string }): Promise<ApiResult<Category>> =>
				wrap(() =>
					this.clients.blog.put<Category>(url_path`/blog/categories/${name}`, {
						body: data,
					}),
				),

			delete: (name: string): Promise<ApiResult<void>> =>
				wrap(() => this.clients.blog.delete(url_path`/blog/categories/${name}`)),
		},

		tokens: {
			list: (): Promise<ApiResult<{ tokens: SanitizedToken[] }>> =>
				wrap(() => this.clients.blog.get<{ tokens: SanitizedToken[] }>("/blog/tokens")),

			create: (data: AccessKeyCreate): Promise<ApiResult<CreatedToken>> =>
				wrap(() => this.clients.blog.post<CreatedToken>("/blog/tokens", { body: data })),

			update: (id: string, data: AccessKeyUpdate): Promise<ApiResult<AccessKey>> =>
				wrap(() =>
					this.clients.blog.put<AccessKey>(url_path`/blog/tokens/${id}`, {
						body: data,
					}),
				),

			delete: (id: string): Promise<ApiResult<void>> =>
				wrap(() => this.clients.blog.delete(url_path`/blog/tokens/${id}`)),
		},
	};

	public readonly media = {
		profiles: {
			list: (): Promise<ApiResult<Profile[]>> =>
				wrap(async () => {
					const res = await this.clients.media.get<{ profiles: Profile[] }>("/profiles");
					return res.profiles;
				}),

			create: (data: CreateProfileInput): Promise<ApiResult<Profile>> =>
				wrap(() => this.clients.media.post<Profile>("/profiles", { body: data })),

			get: (id: string): Promise<ApiResult<Profile>> =>
				wrap(() => this.clients.media.get<Profile>(url_path`/profiles/${id}`)),

			update: (id: string, data: UpdateProfileInput): Promise<ApiResult<Profile>> =>
				wrap(() => this.clients.media.patch<Profile>(url_path`/profiles/${id}`, { body: data })),

			delete: (id: string): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() => this.clients.media.delete<{ success: boolean }>(url_path`/profiles/${id}`)),

			filters: {
				list: (profile_id: string): Promise<ApiResult<ProfileFilter[]>> =>
					wrap(async () => {
						const res = await this.clients.media.get<{
							filters: ProfileFilter[];
						}>(url_path`/profiles/${profile_id}/filters`);
						return res.filters;
					}),

				add: (profile_id: string, data: AddFilterInput): Promise<ApiResult<ProfileFilter>> =>
					wrap(() => this.clients.media.post<ProfileFilter>(url_path`/profiles/${profile_id}/filters`, { body: data })),

				remove: (profile_id: string, filter_id: string): Promise<ApiResult<void>> =>
					wrap(() => this.clients.media.delete(url_path`/profiles/${profile_id}/filters/${filter_id}`)),
			},

			/** `before` is an exclusive YYYY-MM-DD cursor (`meta.next_before`), `since` an inclusive YYYY-MM-DD lower bound. */
			timeline: (
				slug: string,
				params?: { limit?: number; before?: string; since?: string },
			): Promise<ApiResult<ProfileTimelineResponse>> =>
				wrap(async () => {
					const query: Record<string, string> = {};
					if (params?.limit) query.limit = String(params.limit);
					if (params?.before) query.before = params.before;
					if (params?.since) query.since = params.since;
					const raw = await this.clients.media.get<unknown>(
						url_path`/profiles/${slug}/timeline`,
						Object.keys(query).length ? { query } : {},
					);
					return ProfileTimelineResponseSchema.parse(raw);
				}),

			/** Exact totals over the profile's whole visible timeline, plus the heatmap's per-day counts. */
			stats: (slug: string): Promise<ApiResult<ProfileStats>> =>
				wrap(async () =>
					ProfileStatsSchema.parse(await this.clients.media.get<unknown>(url_path`/profiles/${slug}/stats`)),
				),

			visibility: {
				get: (profile_id: string): Promise<ApiResult<ProfileVisibility>> =>
					wrap(async () =>
						ProfileVisibilitySchema.parse(
							await this.clients.media.get<unknown>(url_path`/profiles/${profile_id}/visibility`),
						),
					),

				set_repo: (profile_id: string, input: SetRepoVisibilityInput): Promise<ApiResult<SetRepoVisibilityInput>> =>
					wrap(async () =>
						SetRepoVisibilitySchema.parse(
							await this.clients.media.put<unknown>(url_path`/profiles/${profile_id}/visibility/repos`, {
								body: input,
							}),
						),
					),
			},
		},

		connections: {
			list: (profile_id: string, options?: { include_settings?: boolean }): Promise<ApiResult<MediaConnection[]>> =>
				wrap(async () => {
					const query: Record<string, string> = { profile_id };
					if (options?.include_settings) query.include_settings = "true";
					return MediaConnectionsResponseSchema.parse(await this.clients.media.get<unknown>("/connections", { query }))
						.accounts;
				}),

			create: (data: {
				profile_id: string;
				platform: string;
				access_token: string;
				refresh_token?: string;
				platform_user_id?: string;
				platform_username?: string;
				token_expires_at?: string;
			}): Promise<ApiResult<MediaConnectionCreated>> =>
				wrap(async () =>
					MediaConnectionCreatedSchema.parse(await this.clients.media.post<unknown>("/connections", { body: data })),
				),

			delete: (account_id: string): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() => this.clients.media.delete<{ success: boolean }>(url_path`/connections/${account_id}`)),

			refresh: (account_id: string): Promise<ApiResult<unknown>> =>
				wrap(() => this.clients.media.post<unknown>(url_path`/connections/${account_id}/refresh`)),

			refreshAll: (): Promise<ApiResult<unknown>> =>
				wrap(() => this.clients.media.post<unknown>("/connections/refresh-all")),

			updateStatus: (account_id: string, is_active: boolean): Promise<ApiResult<MediaConnectionStatus>> =>
				wrap(async () =>
					MediaConnectionStatusSchema.parse(
						await this.clients.media.patch<unknown>(url_path`/connections/${account_id}`, {
							body: { is_active },
						}),
					),
				),

			settings: {
				get: (account_id: string): Promise<ApiResult<PlatformSettings>> =>
					wrap(() => this.clients.media.get<PlatformSettings>(url_path`/connections/${account_id}/settings`)),

				update: (account_id: string, settings: Record<string, unknown>): Promise<ApiResult<{ updated: boolean }>> =>
					wrap(() =>
						this.clients.media.put<{ updated: boolean }>(url_path`/connections/${account_id}/settings`, {
							body: { settings },
						}),
					),
			},

			repos: (account_id: string): Promise<ApiResult<MediaGithubRepo[]>> =>
				wrap(async () => {
					const res = await this.clients.media.get<{ repos: MediaGithubRepo[] }>(
						url_path`/connections/${account_id}/repos`,
					);
					return res.repos;
				}),

			subreddits: (account_id: string): Promise<ApiResult<string[]>> =>
				wrap(async () => {
					const res = await this.clients.media.get<{
						subreddits: string[];
						username: string;
					}>(url_path`/connections/${account_id}/subreddits`);
					return res.subreddits;
				}),
		},

		credentials: {
			check: (
				platform: string,
				profile_id: string,
			): Promise<
				ApiResult<{
					exists: boolean;
					isVerified: boolean;
					clientId: string | null;
				}>
			> =>
				wrap(() =>
					this.clients.media.get<{
						exists: boolean;
						isVerified: boolean;
						clientId: string | null;
					}>(url_path`/credentials/${platform}`, { query: { profile_id } }),
				),

			save: (
				platform: string,
				data: {
					profile_id: string;
					client_id: string;
					client_secret: string;
					redirect_uri?: string;
					reddit_username?: string;
				},
			): Promise<ApiResult<{ success: boolean; id: string }>> =>
				wrap(() =>
					this.clients.media.post<{ success: boolean; id: string }>(url_path`/credentials/${platform}`, { body: data }),
				),

			delete: (platform: string, profile_id: string): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() =>
					this.clients.media.delete<{ success: boolean }>(url_path`/credentials/${platform}`, {
						query: { profile_id },
					}),
				),
		},

		timeline: {
			get: (user_id: string, params?: { from?: string; to?: string }): Promise<ApiResult<Timeline>> =>
				wrap(() => {
					const query: Record<string, string> = {};
					if (params?.from) query.from = params.from;
					if (params?.to) query.to = params.to;
					return this.clients.media.get<Timeline>(
						url_path`/timeline/${user_id}`,
						Object.keys(query).length ? { query } : {},
					);
				}),

			getRaw: (user_id: string, platform: string, account_id: string): Promise<ApiResult<unknown>> =>
				wrap(() =>
					this.clients.media.get<unknown>(url_path`/timeline/${user_id}/raw/${platform}`, {
						query: { account_id },
					}),
				),
		},
	};

	/**
	 * User namespace with Result-wrapped operations
	 */
	public readonly activity = {
		ai: (options?: { limit?: number; since?: string }): Promise<ApiResult<{ sessions: unknown[] }>> =>
			wrap(() => {
				const query: Record<string, string> = {};
				if (options?.limit) query.limit = String(options.limit);
				if (options?.since) query.since = options.since;
				return this.clients.projects.get<{ sessions: unknown[] }>(
					"/activity/ai",
					Object.keys(query).length ? { query } : {},
				);
			}),
	};

	/** v2.4 (task A5.3) — the fold's dual-read verification verb. */
	public readonly admin = {
		verifyFold: (): Promise<ApiResult<FoldVerifyReport>> =>
			wrap(() => this.clients.admin.get<FoldVerifyReport>("/admin/verify-fold")),

		/** v2.4 (B3, CSS-exfil fix) — re-scrubs `<style>` blocks in every already-stored doc the caller owns. */
		reconcileDocsCss: (): Promise<ApiResult<ReconcileCssReport>> =>
			wrap(() => this.clients.admin.post<ReconcileCssReport>("/admin/reconcile-docs-css")),
	};

	public readonly user = {
		/**
		 * Get the authenticated user's identity (id, name, github_id, task_view).
		 * Single source of truth for resolving `owner_id` on task/milestone/goal
		 * upserts — the API rejects any owner_id that doesn't match the caller.
		 */
		me: (): Promise<ApiResult<{ id: string; name: string | null; github_id: number | null; task_view: string }>> =>
			wrap(() =>
				this.clients.auth.get<{ id: string; name: string | null; github_id: number | null; task_view: string }>(
					"/user/me",
				),
			),

		/**
		 * Get user activity history
		 */
		history: (): Promise<ApiResult<HistoryAction[]>> =>
			wrap(() => this.clients.auth.get<HistoryAction[]>("/user/history")),

		/**
		 * Update user preferences
		 */
		preferences: (data: {
			id: string;
			task_view: string;
		}): Promise<ApiResult<{ id: string; name: string | null; task_view: string }>> =>
			wrap(() =>
				this.clients.auth.patch<{ id: string; name: string | null; task_view: string }>("/user/preferences", {
					body: data,
				}),
			),
	};

	/**
	 * Get request history for debugging
	 */
	public history() {
		return this.clients.projects.history();
	}

	/**
	 * Pulse analytics and monitoring namespace
	 */
	public readonly pulse = {
		/**
		 * Get summary analytics for a project
		 */
		summary: (input: {
			project_id: string;
			range: "24h" | "7d" | "30d" | "90d" | { from: number; to: number };
		}): Promise<ApiResult<PulseSummary>> =>
			wrap(async () => {
				const raw = await this.clients.pulse.get<unknown>(
					"/summary/:project_id".replace(":project_id", input.project_id),
					{
						query:
							typeof input.range === "string"
								? { range: input.range }
								: { from: String(input.range.from), to: String(input.range.to) },
					},
				);
				return PulseSummarySchema.parse(raw);
			}),

		/**
		 * List events for a project
		 */
		events: (input: {
			project_id: string;
			name?: string;
			level?: string;
			ts_from?: number;
			ts_to?: number;
			search?: string;
			limit?: number;
			cursor?: string;
		}): Promise<ApiResult<PulseEventsPage>> =>
			wrap(async () => {
				const query: Record<string, string> = {};
				if (input.name) query.name = input.name;
				if (input.level) query.level = input.level;
				if (typeof input.ts_from === "number") query.ts_from = String(input.ts_from);
				if (typeof input.ts_to === "number") query.ts_to = String(input.ts_to);
				if (input.search) query.search = input.search;
				if (input.limit) query.limit = String(input.limit);
				if (input.cursor) query.cursor = input.cursor;
				const raw = await this.clients.pulse.get<unknown>(
					"/events/:project_id".replace(":project_id", input.project_id),
					{
						query,
					},
				);
				return PulseEventsPageSchema.parse(raw);
			}),

		/**
		 * List error issues for a project
		 */
		errors: (input: {
			project_id: string;
			range: "24h" | "7d" | "30d" | "90d" | { from: number; to: number };
			group_by_fingerprint?: boolean;
		}): Promise<ApiResult<PulseErrorsResult>> =>
			wrap(async () => {
				const query: Record<string, string> = {};
				if (typeof input.range === "string") {
					query.range = input.range;
				} else {
					query.from = String(input.range.from);
					query.to = String(input.range.to);
				}
				if (input.group_by_fingerprint) query.group_by_fingerprint = "true";
				const raw = await this.clients.pulse.get<unknown>(
					"/errors/:project_id".replace(":project_id", input.project_id),
					{
						query,
					},
				);
				return PulseErrorsResultSchema.parse(raw);
			}),

		/**
		 * List logs for a project
		 */
		logs: (input: {
			project_id: string;
			range: "24h" | "7d" | "30d" | "90d" | { from: number; to: number };
			level?: string;
			search?: string;
		}): Promise<ApiResult<PulseLogsResult>> =>
			wrap(async () => {
				const query: Record<string, string> = {};
				if (typeof input.range === "string") {
					query.range = input.range;
				} else {
					query.from = String(input.range.from);
					query.to = String(input.range.to);
				}
				if (input.level) query.level = input.level;
				if (input.search) query.search = input.search;
				const raw = await this.clients.pulse.get<unknown>(
					"/logs/:project_id".replace(":project_id", input.project_id),
					{ query },
				);
				return PulseLogsResultSchema.parse(raw);
			}),

		/**
		 * Get latency metrics for a project
		 */
		latency: (input: {
			project_id: string;
			range: "24h" | "7d" | "30d" | "90d" | { from: number; to: number };
			route?: string;
			percentiles?: number[];
		}): Promise<ApiResult<PulseLatencyResult>> =>
			wrap(async () => {
				const query: Record<string, string> = {};
				if (typeof input.range === "string") {
					query.range = input.range;
				} else {
					query.from = String(input.range.from);
					query.to = String(input.range.to);
				}
				if (input.route) query.route = input.route;
				if (input.percentiles && input.percentiles.length > 0) query.percentiles = input.percentiles.join(",");
				const raw = await this.clients.pulse.get<unknown>(
					"/latency/:project_id".replace(":project_id", input.project_id),
					{
						query,
					},
				);
				return PulseLatencyResultSchema.parse(raw);
			}),

		/**
		 * Subscription management
		 */
		subs: {
			/**
			 * List subscriptions for a project
			 */
			list: (input: { project_id: string }): Promise<ApiResult<unknown[]>> =>
				wrap(() => this.clients.pulse.get<unknown[]>("/admin/subs", { query: { project_id: input.project_id } })),

			/**
			 * Create a subscription
			 */
			create: (input: {
				project_id: string;
				name: string;
				filter: Record<string, unknown>;
				channel: Record<string, unknown>;
				cooldown_seconds?: number;
			}): Promise<ApiResult<{ id: string }>> =>
				wrap(() =>
					this.clients.pulse.post<{ id: string }>("/admin/subs", {
						body: {
							project_id: input.project_id,
							name: input.name,
							filter: input.filter,
							channel: input.channel,
							cooldown_seconds: input.cooldown_seconds,
						},
					}),
				),

			/**
			 * Get a subscription by ID
			 */
			get: (id: string): Promise<ApiResult<unknown>> =>
				wrap(() => this.clients.pulse.get<unknown>(url_path`/admin/subs/${id}`)),

			/**
			 * Update a subscription
			 */
			update: (
				id: string,
				patch: Partial<{
					name: string;
					filter: Record<string, unknown>;
					channel: Record<string, unknown>;
					cooldown_seconds: number;
				}>,
			): Promise<ApiResult<unknown>> =>
				wrap(() => this.clients.pulse.patch<unknown>(url_path`/admin/subs/${id}`, { body: patch })),

			/**
			 * Delete a subscription
			 */
			delete: (id: string): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() => this.clients.pulse.delete<{ success: boolean }>(url_path`/admin/subs/${id}`)),
		},

		/**
		 * Ingest key management
		 */
		keys: {
			/**
			 * List ingest keys for a project
			 */
			list: (input: { project_id: string }): Promise<ApiResult<unknown[]>> =>
				wrap(() => this.clients.pulse.get<unknown[]>("/admin/keys", { query: { project_id: input.project_id } })),

			/**
			 * Create a new ingest key (returns plaintext only once)
			 */
			create: (input: {
				project_id: string;
				name?: string;
				rate_limit_per_min?: number;
			}): Promise<ApiResult<{ id: string; plaintext: string; project_id: string }>> =>
				wrap(() =>
					this.clients.pulse.post<{ id: string; plaintext: string; project_id: string }>("/admin/keys", {
						body: {
							project_id: input.project_id,
							name: input.name,
							rate_limit_per_min: input.rate_limit_per_min,
						},
					}),
				),

			/**
			 * Delete an ingest key
			 */
			delete: (id: string, input: { project_id: string }): Promise<ApiResult<{ success: boolean }>> =>
				wrap(() =>
					this.clients.pulse.delete<{ success: boolean }>(url_path`/admin/keys/${id}`, {
						query: { project_id: input.project_id },
					}),
				),
		},
	};

	/**
	 * Pipelines namespace with Result-wrapped operations
	 */
	public readonly pipelines = {
		/**
		 * Dashboard namespace — Phase 2.D observability slice. Aggregates
		 * `pipeline_run`, `pipeline_stage_event`, and `pipeline_approval`
		 * for the project's pipeline_package(s) over `window_ms` and
		 * enriches the response with pulse `/summary` when configured.
		 *
		 * Lives at `GET /v1/pipelines/dashboard?project_id=...&window_ms=...`
		 * on the main worker (unified D1 binding — no orchestrator hop).
		 * Auth: session cookie + ownership check on the project_id.
		 * Cache: `public, max-age=30`.
		 */
		dashboard: {
			get: (input: { project_id: string; window_ms?: number }): Promise<ApiResult<PipelinesDashboardWire>> => {
				const query: Record<string, string> = { project_id: input.project_id };
				if (input.window_ms !== undefined) query.window_ms = String(input.window_ms);
				return wrap(async () =>
					pipelines_dashboard_wire.parse(await this.clients.pipelines.get<unknown>("/pipelines/dashboard", { query })),
				);
			},
		},

		/**
		 * List pipeline runs ordered by `created_at` DESC. Optional filters
		 * narrow by package and/or status; `limit` defaults to 50 server-side
		 * and is capped at 200. Response is Zod-parsed with the wire schema
		 * (`pipeline_run_list_wire`) — a contract-violating body surfaces as
		 * an `ApiResult` error, never as a typed lie.
		 */
		list: (filter?: PipelinesListFilter): Promise<ApiResult<PipelineRunWire[]>> => {
			const query: Record<string, string> = {};
			if (filter?.package_id !== undefined) query.package_id = filter.package_id;
			if (filter?.status !== undefined) query.status = filter.status;
			if (filter?.limit !== undefined) query.limit = String(filter.limit);
			return wrap(async () => {
				const raw = await this.clients.pipelines.get<unknown>(
					"/runs",
					Object.keys(query).length > 0 ? { query } : undefined,
				);
				return pipeline_run_list_wire.parse(raw);
			});
		},

		/**
		 * Get a pipeline run by ID
		 */
		get: (run_id: string): Promise<ApiResult<PipelineRunWire>> =>
			wrap(async () => pipeline_run_wire.parse(await this.clients.pipelines.get<unknown>(url_path`/runs/${run_id}`))),

		/**
		 * Create a new pipeline run
		 */
		create: (input: { package_id: string; version_set_id: string }): Promise<ApiResult<PipelineRunStartWire>> =>
			wrap(async () =>
				pipeline_run_start_wire.parse(await this.clients.pipelines.post<unknown>("/runs", { body: input })),
			),

		/**
		 * Approve a stage in a pipeline run. Identity is resolved
		 * server-side by the worker proxy (`X-Devpad-Actor` header) — the
		 * caller never supplies a `user_id`. Approvals are human-only:
		 * api-channel callers get `403 human_approval_required`; approve
		 * from the devpad web UI while signed in.
		 */
		approve: (
			run_id: string,
			input: { stage_name: string; decision: "approved" | "denied"; reason?: string },
		): Promise<ApiResult<void>> =>
			wrap(() =>
				this.clients.pipelines.post(url_path`/runs/${run_id}/approve`, {
					body: input,
				}),
			),

		/**
		 * Cancel a pipeline run
		 */
		cancel: (run_id: string): Promise<ApiResult<void>> =>
			wrap(() => this.clients.pipelines.post(url_path`/runs/${run_id}/cancel`, { body: {} })),

		/**
		 * Rollback a pipeline run
		 */
		rollback: (run_id: string): Promise<ApiResult<void>> =>
			wrap(() => this.clients.pipelines.post(url_path`/runs/${run_id}/rollback`, { body: {} })),

		/**
		 * Re-dispatch a FAILED external production dispatch (#155). Human-only:
		 * only valid when the run's production dispatch row is `failed` —
		 * any other state is a 4xx from the orchestrator. api-channel callers
		 * get `403 human_approval_required` from the worker proxy; call from
		 * the devpad web UI while signed in.
		 */
		redispatch: (run_id: string): Promise<ApiResult<void>> =>
			wrap(() => this.clients.pipelines.post(url_path`/runs/${run_id}/redispatch`, { body: {} })),

		/**
		 * Read a run's dispatch ledger (`GET /v1/runs/:id/dispatches`): one
		 * row per stage with claim/dispatch status, error text and actor.
		 */
		dispatches: (run_id: string): Promise<ApiResult<PipelineDispatches>> =>
			wrap(async () =>
				pipeline_dispatch_ledger_wire.parse(
					await this.clients.pipelines.get<unknown>(url_path`/runs/${run_id}/dispatches`),
				),
			),

		/**
		 * Stage-event namespace — Phase 2.C webhook ingestion + read-back.
		 *
		 * `ingest` posts a webhook event against an in-flight run; auth
		 * mode is the standard bearer/session header (admin bypass; session
		 * must carry `runs:events` and matching `package_id`). Server-side
		 * stamps `payload.source = "external"`. Idempotency: same
		 * `idempotency_key` + same payload returns `{ duplicated: true }`;
		 * same key + different payload returns a 400 validation_error.
		 *
		 * `list` is read-only and returns the run's events newest-first.
		 */
		events: {
			ingest: (
				run_id: string,
				input: { stage_name: string; kind: StageEventKind; payload?: unknown; idempotency_key: string },
			): Promise<ApiResult<PipelineIngestResponseWire>> =>
				wrap(async () =>
					pipeline_ingest_response_wire.parse(
						await this.clients.pipelines.post<unknown>(url_path`/runs/${run_id}/events`, {
							body: input,
						}),
					),
				),

			list: (run_id: string): Promise<ApiResult<PipelineStageEventWire[]>> =>
				wrap(async () =>
					pipeline_stage_event_list_wire.parse(
						await this.clients.pipelines.get<unknown>(url_path`/runs/${run_id}/events`),
					),
				),
		},

		/**
		 * Grants namespace
		 */
		grants: {
			/**
			 * List grants for a package
			 */
			list: (package_id?: string): Promise<ApiResult<PipelineGrantWire[]>> =>
				wrap(async () => {
					const raw = await this.clients.pipelines.get<unknown>("/grants", {
						query: package_id ? { package_id } : {},
					});
					return pipeline_grant_list_wire.parse(raw);
				}),

			/**
			 * Approve a pending grant. Human-only — the actor is resolved
			 * server-side by the worker proxy; api-channel callers get
			 * `403 human_approval_required`.
			 */
			approve: (grant_id: string): Promise<ApiResult<PipelineGrantWire>> =>
				wrap(async () =>
					pipeline_grant_wire.parse(
						await this.clients.pipelines.post<unknown>(url_path`/grants/${grant_id}/approve`, {
							body: {},
						}),
					),
				),

			/**
			 * Deny a pending grant. Human-only — same actor resolution as
			 * `approve`.
			 */
			deny: (grant_id: string, reason?: string): Promise<ApiResult<{ success: true }>> =>
				wrap(async () =>
					pipelines_deny_wire.parse(
						await this.clients.pipelines.post<unknown>(url_path`/grants/${grant_id}/deny`, {
							body: reason !== undefined ? { reason } : {},
						}),
					),
				),
		},

		/**
		 * Packages namespace — full CRUD over pipeline_package rows. Writes
		 * (create/update/delete) require the orchestrator bearer token; the
		 * HttpClient picks it up via the standard auth header injection.
		 */
		packages: {
			/**
			 * List packages, optionally filtered by linked devpad project.
			 * Packages with `project_id = null` are not yet linked.
			 */
			list: (filter?: {
				project_id?: string;
				include_archived?: boolean;
			}): Promise<ApiResult<PipelinePackageWire[]>> => {
				const query: Record<string, string> = {};
				if (filter?.project_id !== undefined) query.project_id = filter.project_id;
				if (filter?.include_archived) query.include_archived = "true";
				return wrap(async () => {
					const raw = await this.clients.pipelines.get<unknown>(
						"/packages",
						Object.keys(query).length > 0 ? { query } : undefined,
					);
					return pipeline_package_list_wire.parse(raw);
				});
			},

			/**
			 * Get a single package by id
			 */
			get: (package_id: string): Promise<ApiResult<PipelinePackageWire>> =>
				wrap(async () =>
					pipeline_package_wire.parse(await this.clients.pipelines.get<unknown>(url_path`/packages/${package_id}`)),
				),

			/**
			 * Register a new pipeline package. `id` is canonically the same as
			 * `name` per existing convention but is supplied explicitly so the
			 * orchestrator can disambiguate renames without conflicts.
			 */
			create: (input: {
				id: string;
				name: string;
				owner_id: string;
				repo_url?: string | null;
				project_id?: string | null;
				default_template_ref?: string | null;
			}): Promise<ApiResult<PipelinePackageWire>> =>
				wrap(async () =>
					pipeline_package_wire.parse(await this.clients.pipelines.post<unknown>("/packages", { body: input })),
				),

			/**
			 * Partially update a package row. Missing keys preserve existing
			 * values; explicit `null` clears the field.
			 */
			update: (
				package_id: string,
				input: {
					repo_url?: string | null;
					project_id?: string | null;
					default_template_ref?: string | null;
					script_name_overrides?: Record<string, string> | null;
				},
			): Promise<ApiResult<PipelinePackageWire>> =>
				wrap(async () =>
					pipeline_package_wire.parse(
						await this.clients.pipelines.patch<unknown>(url_path`/packages/${package_id}`, { body: input }),
					),
				),

			/**
			 * Remove a package. Refuses (409) if pipeline_run rows still
			 * reference the package — clean up runs first.
			 */
			delete: (package_id: string): Promise<ApiResult<{ deleted: true }>> =>
				wrap(async () =>
					pipelines_deleted_wire.parse(await this.clients.pipelines.delete<unknown>(url_path`/packages/${package_id}`)),
				),

			/**
			 * Hide a package and make it inert, keeping its history. Refused
			 * (409) while it has runs in flight.
			 */
			archive: (package_id: string): Promise<ApiResult<PipelinePackageWire>> =>
				wrap(async () =>
					pipeline_package_wire.parse(
						await this.clients.pipelines.post<unknown>(url_path`/packages/${package_id}/archive`, { body: {} }),
					),
				),

			unarchive: (package_id: string): Promise<ApiResult<PipelinePackageWire>> =>
				wrap(async () =>
					pipeline_package_wire.parse(
						await this.clients.pipelines.post<unknown>(url_path`/packages/${package_id}/unarchive`, { body: {} }),
					),
				),
		},

		/**
		 * Analysis-template namespace — admin-gated CRUD for the
		 * `pipeline_analysis_template` table. Phase 2.A surface; each
		 * call requires the orchestrator's bearer token (literal
		 * `PIPELINES_TOKEN`). `owner_id` is required on every operation
		 * — single-tenant today, but the column is in place so multi-user
		 * ACLs slot in later.
		 */
		analysis_templates: {
			/**
			 * List templates for an owner.
			 */
			list: (input: { owner_id: string }): Promise<ApiResult<PipelineAnalysisTemplate[]>> =>
				wrap(async () =>
					pipeline_analysis_template_list_wire.parse(
						await this.clients.pipelines.get<unknown>("/analysis-templates", {
							query: { owner_id: input.owner_id },
						}),
					),
				),

			/**
			 * Get a single template by id, scoped to its owner. 404 when
			 * unknown or owned by a different user.
			 */
			get: (id: string, input: { owner_id: string }): Promise<ApiResult<PipelineAnalysisTemplate>> =>
				wrap(async () =>
					pipeline_analysis_template_wire.parse(
						await this.clients.pipelines.get<unknown>(url_path`/analysis-templates/${id}`, {
							query: { owner_id: input.owner_id },
						}),
					),
				),

			/**
			 * Create a new analysis template. `threshold_dsl` is parsed
			 * server-side; parse failure returns 400 `validation_error`
			 * with `field: "threshold_dsl"` and a descriptive message.
			 * `window_ms` defaults to 600_000 (10 min) when omitted.
			 */
			create: (input: {
				owner_id: string;
				name: string;
				threshold_dsl: string;
				query_dsl?: unknown;
				window_ms?: number;
			}): Promise<ApiResult<PipelineAnalysisTemplate>> =>
				wrap(async () =>
					pipeline_analysis_template_wire.parse(
						await this.clients.pipelines.post<unknown>("/analysis-templates", { body: input }),
					),
				),

			/**
			 * Partial patch — only the supplied fields are touched.
			 * Re-validates `threshold_dsl` when supplied; same
			 * `validation_error` shape as create on parse failure.
			 */
			update: (
				id: string,
				input: {
					owner_id: string;
					name?: string;
					threshold_dsl?: string;
					query_dsl?: unknown;
					window_ms?: number;
				},
			): Promise<ApiResult<PipelineAnalysisTemplate>> =>
				wrap(async () =>
					pipeline_analysis_template_wire.parse(
						await this.clients.pipelines.patch<unknown>(url_path`/analysis-templates/${id}`, { body: input }),
					),
				),

			/**
			 * Hard-delete the template. Does NOT consult
			 * `pipeline_run.resolved_gates` — runs snapshot their gate
			 * template at resolve-time, so deletion never orphans
			 * in-flight runs.
			 */
			delete: (id: string, input: { owner_id: string }): Promise<ApiResult<{ deleted: true }>> =>
				wrap(async () =>
					pipelines_deleted_wire.parse(
						await this.clients.pipelines.delete<unknown>(url_path`/analysis-templates/${id}`, {
							query: { owner_id: input.owner_id },
						}),
					),
				),
		},

		/**
		 * OIDC trust-policy namespace — admin-gated CRUD for the
		 * `pipeline_oidc_trust` table. Phase 15.D surface; each call requires
		 * the orchestrator's bearer token (literal `PIPELINES_TOKEN`).
		 * `owner_id` is required on every operation — single-tenant today,
		 * but the column is in place so multi-user ACLs slot in later.
		 */
		oidc_trust: {
			/**
			 * List policies for an owner, ordered created_at DESC, id ASC —
			 * matches the trust-matcher resolution order so the management UI
			 * shows the policy that would be picked first.
			 */
			list: (input: { owner_id: string }): Promise<ApiResult<PipelineOidcTrust[]>> =>
				wrap(async () =>
					pipeline_oidc_trust_list_wire.parse(
						await this.clients.pipelines.get<unknown>("/oidc-trust", { query: { owner_id: input.owner_id } }),
					),
				),

			/**
			 * Get a single policy by id, scoped to its owner. 404 when
			 * unknown, soft-deleted, or owned by a different user.
			 */
			get: (id: string, input: { owner_id: string }): Promise<ApiResult<PipelineOidcTrust>> =>
				wrap(async () =>
					pipeline_oidc_trust_wire.parse(
						await this.clients.pipelines.get<unknown>(url_path`/oidc-trust/${id}`, {
							query: { owner_id: input.owner_id },
						}),
					),
				),

			/**
			 * Create a new policy. Defaults per plan §I.5: `repo_pattern: "*"`,
			 * `allowed_actions: ["artifacts:upload","runs:start"]`,
			 * `session_ttl_seconds: 900`.
			 */
			create: (input: {
				owner_id: string;
				github_owner: string;
				expected_audience: string;
				provider?: "github";
				repo_pattern?: string;
				allowed_refs?: string[];
				allowed_environments?: string[];
				allowed_actions?: string[];
				session_ttl_seconds?: number;
			}): Promise<ApiResult<PipelineOidcTrust>> =>
				wrap(async () =>
					pipeline_oidc_trust_wire.parse(await this.clients.pipelines.post<unknown>("/oidc-trust", { body: input })),
				),

			/**
			 * Partial patch — only the supplied fields are touched. Validation
			 * runs against the merged record server-side.
			 */
			update: (
				id: string,
				input: {
					owner_id: string;
					github_owner?: string;
					expected_audience?: string;
					repo_pattern?: string;
					allowed_refs?: string[];
					allowed_environments?: string[];
					allowed_actions?: string[];
					session_ttl_seconds?: number;
				},
			): Promise<ApiResult<PipelineOidcTrust>> =>
				wrap(async () =>
					pipeline_oidc_trust_wire.parse(
						await this.clients.pipelines.patch<unknown>(url_path`/oidc-trust/${id}`, { body: input }),
					),
				),

			/**
			 * Soft-delete a policy (sets `deleted = true`; row preserved for
			 * audit). The matcher and management list both skip soft-deleted
			 * rows.
			 */
			delete: (id: string, input: { owner_id: string }): Promise<ApiResult<{ deleted: true }>> =>
				wrap(async () =>
					pipelines_deleted_wire.parse(
						await this.clients.pipelines.delete<unknown>(url_path`/oidc-trust/${id}`, {
							query: { owner_id: input.owner_id },
						}),
					),
				),
		},
	};

	/**
	 * Get the API key
	 */
	public getApiKey(): string {
		return this.api_key_field;
	}

	/**
	 * Get the authentication mode
	 */
	public getAuthMode(): AuthMode {
		return this.auth_mode_field;
	}
}
