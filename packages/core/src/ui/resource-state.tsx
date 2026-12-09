/**
 * @module ui/resource-state
 *
 * Loading / error / data switching for async Solid data (promoted from media).
 * `ResourceState` takes a Solid resource; `AsyncState` takes plain
 * loading/error/data values. Load failures render a compact error Banner;
 * `ErrorDisplay` is the inline (row-level) error line.
 */
import { Banner, Spinner } from "@f0rbit/ui";
import { type JSX, Show } from "solid-js";

/**
 * Solid's `Resource.error` is typed `any`; read it through this guard so the
 * `any` never reaches a consumer. Non-Error rejections are wrapped.
 */
export const error_of = (resource: { error: unknown }): Error | undefined => {
	const failure: unknown = resource.error;
	if (failure === undefined || failure === null) return undefined;
	return failure instanceof Error ? failure : new Error(typeof failure === "string" ? failure : "Unknown error");
};

export type LoadingProps = {
	message?: string;
	size?: "sm" | "md" | "lg";
	children?: JSX.Element;
};

export function Loading(props: LoadingProps) {
	return (
		<div class="resource-loading" role="status">
			{props.children ?? <Spinner size={props.size ?? "md"} />}
			<Show when={props.message}>
				<p class="text-faint text-sm">{props.message}</p>
			</Show>
		</div>
	);
}

export type ErrorDisplayProps = {
	message: string;
	prefix?: string;
	class?: string;
};

export function ErrorDisplay(props: ErrorDisplayProps) {
	const text = () => (props.prefix ? `${props.prefix}: ${props.message}` : props.message);
	return <p class={["resource-error", props.class ?? ""].filter(Boolean).join(" ")}>{text()}</p>;
}

function LoadFailure(props: { prefix: string | undefined; message: string }) {
	return (
		<Banner tone="error" size="compact" title={props.prefix ?? "failed to load"}>
			{props.message}
		</Banner>
	);
}

export type ResourceLike<T> = {
	(): T | undefined;
	loading: boolean;
	error: Error | undefined;
};

export type ResourceStateProps<T> = {
	resource: ResourceLike<T>;
	loadingMessage?: string;
	errorPrefix?: string;
	loadingFallback?: JSX.Element;
	children: (data: NonNullable<T>) => JSX.Element;
};

export function ResourceState<T>(props: ResourceStateProps<T>) {
	return (
		<>
			<Show when={props.resource.loading}>{props.loadingFallback ?? <Loading message={props.loadingMessage} />}</Show>

			<Show when={props.resource.error}>
				{(err) => <LoadFailure prefix={props.errorPrefix} message={err().message} />}
			</Show>

			<Show when={!props.resource.loading && !props.resource.error && props.resource()} keyed>
				{(data) => props.children(data)}
			</Show>
		</>
	);
}

export type AsyncStateProps<T> = {
	loading: boolean;
	error: Error | undefined;
	data: T | undefined;
	loadingMessage?: string;
	errorPrefix?: string;
	loadingFallback?: JSX.Element;
	children: (data: T) => JSX.Element;
};

export function AsyncState<T>(props: AsyncStateProps<T>) {
	return (
		<>
			<Show when={props.loading}>{props.loadingFallback ?? <Loading message={props.loadingMessage} />}</Show>

			<Show when={props.error}>{(err) => <LoadFailure prefix={props.errorPrefix} message={err().message} />}</Show>

			<Show when={!props.loading && !props.error && props.data} keyed>
				{(data) => props.children(data)}
			</Show>
		</>
	);
}
