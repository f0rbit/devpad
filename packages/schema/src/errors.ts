import { err, type Result } from "@f0rbit/corpus";

export type BaseError = { kind: string; message?: string };
export type NotFoundError = BaseError & { kind: "not_found"; resource: string; id?: string };
export type ForbiddenError = BaseError & { kind: "forbidden"; reason?: string };
export type ValidationError = BaseError & { kind: "validation"; errors: Record<string, string[]> };
export type RateLimitedError = BaseError & { kind: "rate_limited"; retry_after?: number };
export type StoreError = BaseError & { kind: "store_error"; operation: string };
export type NetworkError = BaseError & { kind: "network_error"; cause?: Error };
export type AuthExpiredError = BaseError & { kind: "auth_expired" };
export type ApiError = BaseError & { kind: "api_error"; status: number };
export type ParseError = BaseError & { kind: "parse_error" };
export type EncryptionError = BaseError & { kind: "encryption_error"; operation: "encrypt" | "decrypt" };
export type DatabaseError = BaseError & { kind: "db_error" };
export type ConflictError = BaseError & {
	kind: "conflict";
	resource?: string;
	id?: string;
	/** Machine-readable cause (e.g. `active_runs`) + the count behind it, when the conflict has one. */
	reason?: string;
	count?: number;
};
export type ProtectedError = BaseError & {
	kind: "protected";
	entity_id?: string;
	modified_by?: string;
	modified_at?: string;
};
export type BadRequestError = BaseError & { kind: "bad_request"; details?: unknown };
export type UnauthorizedError = BaseError & { kind: "unauthorized" };
export type ScanError = BaseError & { kind: "scan_error" };
export type GithubError = BaseError & { kind: "github_error" };
export type ValidationFieldError = BaseError & { kind: "validation_error"; field: string };
// v2.4 (task A4.3) — approval-kind tasks are human-only completable; any
// api-channel attempt to complete/mutate one is rejected with this, mapped
// to HTTP 403 at the route boundary (`graph_error_response`).
export type ApprovalChannelError = BaseError & { kind: "approval_channel"; task_id: string };
// devpad-inbox (task 1.4, AD-6) — an ACTIVE GitHub issue mirror
// (`task_issue.detached_at IS NULL`) owns the task's title/description and
// its COMPLETED transition; any other writer is rejected with this, mapped
// to HTTP 409 at the route boundary. Unlike `protected`, `force` does NOT
// override it — only the mirror writer (`writer:"github"`) passes the guard.
// `fields` lists the violating writes (`title`/`description`, or
// `["completed"]` for a completion attempt); `url` is the issue's GitHub URL.
export type GithubOwnedError = BaseError & { kind: "github_owned"; fields: string[]; url: string };
// devpad-inbox (task 2.1, AD-14) — `file_upstream` is scoped to the caller's
// OWN claimed, active installations; anything else (uninstalled, someone
// else's installation) is rejected with this, carrying the App's
// `install_url` so the caller can connect first. The CLI exits 3 on it.
export type RepoNotInstalledError = BaseError & { kind: "repo_not_installed"; repo: string; install_url: string };
// devpad-inbox (task 6.2, AD-22) — an installation-token write targeted a
// project whose `owner_id` is not the installation's claimant. INTERNAL
// only: it never appears on the wire — a route that sees it answers 404
// (a tenant mismatch is indistinguishable from "not found").
export type TenantMismatchError = BaseError & { kind: "tenant_mismatch" };
// devpad-inbox (task 6.2/6.3) — the mapped repo is no longer part of the
// installation (`removed_at` set, or a transfer moved it away). Route maps
// to HTTP 409.
export type RepoRemovedError = BaseError & { kind: "repo_removed" };
// devpad-inbox (task 6.4, AD-24) — a destructive installation action
// arrived on an API key. Route maps to HTTP 403, reusing the claim flow's
// `session_required` wire code.
export type SessionRequiredError = BaseError & { kind: "session_required" };
/** The task is completed by deciding its pending signoff, never directly. Route maps to HTTP 409. */
export type SignoffRequiredError = BaseError & { kind: "signoff_required"; task_id: string };

export type ServiceError =
	| NotFoundError
	| ForbiddenError
	| ValidationError
	| ValidationFieldError
	| RateLimitedError
	| StoreError
	| NetworkError
	| AuthExpiredError
	| ApiError
	| ParseError
	| EncryptionError
	| DatabaseError
	| ConflictError
	| ProtectedError
	| BadRequestError
	| UnauthorizedError
	| ScanError
	| GithubError
	| ApprovalChannelError
	| GithubOwnedError
	| RepoNotInstalledError
	| TenantMismatchError
	| RepoRemovedError
	| SessionRequiredError
	| SignoffRequiredError;

export type ProviderError = RateLimitedError | AuthExpiredError | NetworkError | ApiError | ParseError;
export type CronError = StoreError | NetworkError | AuthExpiredError | EncryptionError;

export type ErrorContext = {
	timestamp: string;
	stack?: string;
	requestId?: string;
	userId?: string;
	operation?: string;
	[key: string]: unknown;
};
export type ErrorLogEntry = { error: ServiceError; context: ErrorContext };
type ErrorLogFn = (entry: ErrorLogEntry) => void;

const defaultLogger: ErrorLogFn = ({ error, context }) => {
	console.error(`[${context.timestamp}] [${error.kind}]`, error.message || error.kind, {
		...error,
		stack: context.stack?.split("\n").slice(2, 5).join("\n"),
		...context,
	});
};

let errorLogger: ErrorLogFn = defaultLogger;
let contextProvider: (() => Partial<ErrorContext>) | null = null;

export const configureErrorLogging = (config: {
	logger?: ErrorLogFn;
	contextProvider?: () => Partial<ErrorContext>;
}) => {
	if (config.logger) errorLogger = config.logger;
	if (config.contextProvider) contextProvider = config.contextProvider;
};

const logAndReturn = <E extends ServiceError>(error: E, ctx?: Record<string, unknown>): Result<never, E> => {
	const context: ErrorContext = {
		timestamp: new Date().toISOString(),
		stack: new Error().stack,
		...contextProvider?.(),
		...ctx,
	};
	errorLogger({ error, context });
	return err(error);
};

const hasKind = (e: unknown, kind: string): boolean =>
	typeof e === "object" && e !== null && "kind" in e && (e as { kind: string }).kind === kind;

export const isNotFoundError = (e: unknown): e is NotFoundError => hasKind(e, "not_found");
export const isForbiddenError = (e: unknown): e is ForbiddenError => hasKind(e, "forbidden");
export const isValidationError = (e: unknown): e is ValidationError => hasKind(e, "validation");
export const isRateLimitedError = (e: unknown): e is RateLimitedError => hasKind(e, "rate_limited");
export const isStoreError = (e: unknown): e is StoreError => hasKind(e, "store_error");
export const isNetworkError = (e: unknown): e is NetworkError => hasKind(e, "network_error");
export const isAuthExpiredError = (e: unknown): e is AuthExpiredError => hasKind(e, "auth_expired");
export const isApiError = (e: unknown): e is ApiError => hasKind(e, "api_error");
export const isParseError = (e: unknown): e is ParseError => hasKind(e, "parse_error");
export const isEncryptionError = (e: unknown): e is EncryptionError => hasKind(e, "encryption_error");
export const isDatabaseError = (e: unknown): e is DatabaseError => hasKind(e, "db_error");
export const isConflictError = (e: unknown): e is ConflictError => hasKind(e, "conflict");
export const isProtectedError = (e: unknown): e is ProtectedError => hasKind(e, "protected");
export const isBadRequestError = (e: unknown): e is BadRequestError => hasKind(e, "bad_request");
export const isUnauthorizedError = (e: unknown): e is UnauthorizedError => hasKind(e, "unauthorized");
export const isScanError = (e: unknown): e is ScanError => hasKind(e, "scan_error");
export const isGithubError = (e: unknown): e is GithubError => hasKind(e, "github_error");
export const isValidationFieldError = (e: unknown): e is ValidationFieldError => hasKind(e, "validation_error");
export const isApprovalChannelError = (e: unknown): e is ApprovalChannelError => hasKind(e, "approval_channel");
export const isGithubOwnedError = (e: unknown): e is GithubOwnedError => hasKind(e, "github_owned");
export const isRepoNotInstalledError = (e: unknown): e is RepoNotInstalledError => hasKind(e, "repo_not_installed");
export const isTenantMismatchError = (e: unknown): e is TenantMismatchError => hasKind(e, "tenant_mismatch");
export const isRepoRemovedError = (e: unknown): e is RepoRemovedError => hasKind(e, "repo_removed");
export const isSessionRequiredError = (e: unknown): e is SessionRequiredError => hasKind(e, "session_required");
export const isSignoffRequiredError = (e: unknown): e is SignoffRequiredError => hasKind(e, "signoff_required");
export const isServiceError = (e: unknown): e is ServiceError =>
	isNotFoundError(e) ||
	isForbiddenError(e) ||
	isValidationError(e) ||
	isValidationFieldError(e) ||
	isRateLimitedError(e) ||
	isStoreError(e) ||
	isNetworkError(e) ||
	isAuthExpiredError(e) ||
	isApiError(e) ||
	isParseError(e) ||
	isEncryptionError(e) ||
	isDatabaseError(e) ||
	isConflictError(e) ||
	isProtectedError(e) ||
	isBadRequestError(e) ||
	isUnauthorizedError(e) ||
	isScanError(e) ||
	isGithubError(e) ||
	isApprovalChannelError(e) ||
	isGithubOwnedError(e) ||
	isRepoNotInstalledError(e) ||
	isTenantMismatchError(e) ||
	isRepoRemovedError(e) ||
	isSessionRequiredError(e) ||
	isSignoffRequiredError(e);
export const isRetryableError = (e: unknown): boolean => isRateLimitedError(e) || isNetworkError(e);

export const notFound = (resource: string, id?: string, ctx?: Record<string, unknown>): Result<never, NotFoundError> =>
	logAndReturn({ kind: "not_found", resource, ...(id && { id }) }, ctx);
export const forbidden = (reason?: string, ctx?: Record<string, unknown>): Result<never, ForbiddenError> =>
	logAndReturn({ kind: "forbidden", ...(reason && { reason, message: reason }) }, ctx);
export const validation = (
	errors: Record<string, string[]>,
	ctx?: Record<string, unknown>,
): Result<never, ValidationError> => logAndReturn({ kind: "validation", errors }, ctx);
export const rateLimited = (retry_after?: number, ctx?: Record<string, unknown>): Result<never, RateLimitedError> =>
	logAndReturn({ kind: "rate_limited", ...(retry_after !== undefined && { retry_after }) }, ctx);
export const storeError = (
	operation: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, StoreError> => logAndReturn({ kind: "store_error", operation, ...(message && { message }) }, ctx);
export const networkError = (
	cause?: Error,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, NetworkError> =>
	logAndReturn({ kind: "network_error", ...(cause && { cause }), ...(message && { message }) }, ctx);
export const authExpired = (message?: string, ctx?: Record<string, unknown>): Result<never, AuthExpiredError> =>
	logAndReturn({ kind: "auth_expired", ...(message && { message }) }, ctx);
export const apiError = (status: number, message?: string, ctx?: Record<string, unknown>): Result<never, ApiError> =>
	logAndReturn({ kind: "api_error", status, ...(message && { message }) }, ctx);
export const parseError = (message?: string, ctx?: Record<string, unknown>): Result<never, ParseError> =>
	logAndReturn({ kind: "parse_error", ...(message && { message }) }, ctx);
export const encryptionError = (
	operation: "encrypt" | "decrypt",
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, EncryptionError> =>
	logAndReturn({ kind: "encryption_error", operation, ...(message && { message }) }, ctx);
export const dbError = (message?: string, ctx?: Record<string, unknown>): Result<never, DatabaseError> =>
	logAndReturn({ kind: "db_error", ...(message && { message }) }, ctx);
export const conflict = (
	resource?: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, ConflictError> =>
	logAndReturn({ kind: "conflict", ...(resource && { resource }), ...(message && { message }) }, ctx);
export const protectedEntity = (
	entity_id?: string,
	message?: string,
	modified_by?: string,
	modified_at?: string,
	ctx?: Record<string, unknown>,
): Result<never, ProtectedError> =>
	logAndReturn(
		{
			kind: "protected",
			...(entity_id && { entity_id }),
			...(message && { message }),
			...(modified_by && { modified_by }),
			...(modified_at && { modified_at }),
		},
		ctx,
	);
export const badRequest = (
	message?: string,
	details?: unknown,
	ctx?: Record<string, unknown>,
): Result<never, BadRequestError> =>
	logAndReturn({ kind: "bad_request", ...(message && { message }), ...(details !== undefined && { details }) }, ctx);
export const unauthorized = (message?: string, ctx?: Record<string, unknown>): Result<never, UnauthorizedError> =>
	logAndReturn({ kind: "unauthorized", ...(message && { message }) }, ctx);
export const scanError = (message?: string, ctx?: Record<string, unknown>): Result<never, ScanError> =>
	logAndReturn({ kind: "scan_error", ...(message && { message }) }, ctx);
export const githubError = (message?: string, ctx?: Record<string, unknown>): Result<never, GithubError> =>
	logAndReturn({ kind: "github_error", ...(message && { message }) }, ctx);
export const validationFieldError = (
	field: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, ValidationFieldError> =>
	logAndReturn({ kind: "validation_error", field, ...(message && { message }) }, ctx);
export const approvalChannel = (
	task_id: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, ApprovalChannelError> =>
	logAndReturn(
		{
			kind: "approval_channel",
			task_id,
			message: message ?? `Task ${task_id} is an approval node — only a human (auth_channel=user) may complete it`,
		},
		ctx,
	);
export const githubOwned = (
	fields: string[],
	url: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, GithubOwnedError> =>
	logAndReturn(
		{
			kind: "github_owned",
			fields,
			url,
			message: message ?? `Task fields ${fields.join(", ")} are owned by the GitHub issue at ${url}`,
		},
		ctx,
	);
export const repoNotInstalled = (
	repo: string,
	install_url: string,
	message?: string,
	ctx?: Record<string, unknown>,
): Result<never, RepoNotInstalledError> =>
	logAndReturn(
		{
			kind: "repo_not_installed",
			repo,
			install_url,
			message: message ?? `The GitHub App is not installed on ${repo} for this account — install it at ${install_url}`,
		},
		ctx,
	);
export const tenantMismatch = (message?: string, ctx?: Record<string, unknown>): Result<never, TenantMismatchError> =>
	logAndReturn(
		{
			kind: "tenant_mismatch",
			message: message ?? "The project does not belong to the installation's claimant — treating it as unmapped",
		},
		ctx,
	);
export const repoRemoved = (message?: string, ctx?: Record<string, unknown>): Result<never, RepoRemovedError> =>
	logAndReturn({ kind: "repo_removed", message: message ?? "The repo is no longer part of the installation" }, ctx);
export const sessionRequired = (message?: string, ctx?: Record<string, unknown>): Result<never, SessionRequiredError> =>
	logAndReturn(
		{
			kind: "session_required",
			message: message ?? "This action needs the user channel — destructive tenant operations are human-only",
		},
		ctx,
	);

export const signoffRequired = (task_id: string, ctx?: Record<string, unknown>): Result<never, SignoffRequiredError> =>
	logAndReturn(
		{
			kind: "signoff_required",
			task_id,
			message: `Task ${task_id} has a pending sign-off: approve or request changes to decide it`,
		},
		ctx,
	);

export const errors = {
	signoffRequired,
	notFound,
	forbidden,
	validation,
	rateLimited,
	storeError,
	networkError,
	authExpired,
	apiError,
	parseError,
	encryptionError,
	dbError,
	conflict,
	protectedEntity,
	badRequest,
	unauthorized,
	scanError,
	githubError,
	validationFieldError,
	approvalChannel,
	githubOwned,
	repoNotInstalled,
	tenantMismatch,
	repoRemoved,
	sessionRequired,
	is: {
		notFound: isNotFoundError,
		forbidden: isForbiddenError,
		validation: isValidationError,
		validationField: isValidationFieldError,
		rateLimited: isRateLimitedError,
		storeError: isStoreError,
		networkError: isNetworkError,
		authExpired: isAuthExpiredError,
		apiError: isApiError,
		parseError: isParseError,
		encryptionError: isEncryptionError,
		dbError: isDatabaseError,
		conflict: isConflictError,
		protectedEntity: isProtectedError,
		badRequest: isBadRequestError,
		unauthorized: isUnauthorizedError,
		scanError: isScanError,
		githubError: isGithubError,
		approvalChannel: isApprovalChannelError,
		githubOwned: isGithubOwnedError,
		repoNotInstalled: isRepoNotInstalledError,
		tenantMismatch: isTenantMismatchError,
		repoRemoved: isRepoRemovedError,
		sessionRequired: isSessionRequiredError,
		serviceError: isServiceError,
		retryable: isRetryableError,
	},
} as const;
