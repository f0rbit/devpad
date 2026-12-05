import { try_catch } from "@f0rbit/corpus";
import { HTTP_STATUS, handleHttpResponse, handleNetworkError, handleResponseError } from "./error-handlers";
import { ApiError, AuthenticationError } from "./errors";

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type BufferedQueue<T> = {
	latest(): T | null;
	list(): T[];
	add(item: T): void;
	size(): number;
	clear(): void;
};

export class ArrayBufferedQueue<T> implements BufferedQueue<T> {
	private entries: T[] = [];
	private head: number = 0;
	private tail: number = 0;
	private count: number = 0;

	constructor(private readonly capacity: number) {}

	latest(): T | null {
		if (this.count === 0) return null;
		return this.entries[this.tail - 1] ?? null;
	}

	list(): T[] {
		if (this.count === 0) return [];
		if (this.head < this.tail) {
			return this.entries.slice(this.head, this.tail);
		}
		return this.entries.slice(this.head).concat(this.entries.slice(0, this.tail));
	}

	add(item: T): void {
		if (this.count === this.capacity) {
			this.head = (this.head + 1) % this.capacity;
		} else {
			this.count++;
		}
		this.entries[this.tail] = item;
		this.tail = (this.tail + 1) % this.capacity;
	}

	size(): number {
		return this.count;
	}

	clear(): void {
		this.entries = [];
		this.head = 0;
		this.tail = 0;
		this.count = 0;
	}
}

export type RequestOptions = {
	method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
	headers?: Record<string, string>;
	body?: unknown;
	query?: Record<string, string>;
};

export type RequestHistoryEntry = {
	timestamp: string;
	method: string;
	path: string;
	options: RequestOptions;
	url: string;
	status?: number;
	duration?: number;
	error?: string;
};

export class ApiClient {
	private readonly base_url: string;
	private readonly api_key: string;
	private readonly request_history: BufferedQueue<RequestHistoryEntry>;
	private readonly category: string = "api";
	private readonly default_headers: Record<string, string>;
	private readonly custom_fetch?: FetchFn;

	private readonly credentials?: "include" | "omit" | "same-origin";
	private readonly auth_mode: "session" | "key" | "cookie";
	private readonly debug: boolean;

	constructor(options: {
		base_url: string;
		api_key?: string;
		max_history_size?: number;
		category?: string;
		credentials?: "include" | "omit" | "same-origin";
		auth_mode?: "session" | "key" | "cookie";
		default_headers?: Record<string, string>;
		custom_fetch?: FetchFn;
		debug?: boolean;
	}) {
		this.auth_mode = options.auth_mode ?? (options.api_key?.startsWith("jwt:") ? "session" : "key");

		if (this.auth_mode !== "cookie") {
			if (!options.api_key) throw new Error("API key is required");
			if (options.api_key.length < 10) throw new Error("API key is too short");
		}

		this.base_url = options.base_url;
		this.api_key = options.api_key ?? "";
		this.category = options.category || "api";
		this.credentials = options.credentials;
		this.default_headers = options.default_headers ?? {};
		this.custom_fetch = options.custom_fetch;
		this.request_history = new ArrayBufferedQueue<RequestHistoryEntry>(options.max_history_size ?? 5);
		this.debug = options.debug ?? false;
	}

	private buildUrl(path: string, query?: Record<string, string>): string {
		const url = new URL(`${this.base_url}${path}`);

		if (query) {
			Object.entries(query).forEach(([key, value]) => {
				if (value) url.searchParams.append(key, value);
			});
		}

		return url.toString();
	}

	private generateRequestId(): string {
		return `${String(Date.now())}-${Math.random().toString(36).substring(2, 11)}`;
	}

	private async read_body(response: Response): Promise<unknown> {
		if (response.status === HTTP_STATUS.NO_CONTENT) return undefined;
		const text = await response.text();
		if (!text || text.trim() === "" || text.trim() === "null") return undefined;
		const parsed = try_catch(
			(): unknown => JSON.parse(text),
			(error: unknown) => error,
		);
		if (parsed.ok) return parsed.value;
		if (this.debug) {
			console.log(`[DEBUG][${this.category}] response body is not JSON, returning raw text`, {
				error: parsed.error instanceof Error ? parsed.error.message : String(parsed.error),
			});
		}
		return text;
	}

	private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
		const { method = "GET", headers = {}, body, query } = options;
		const url = this.buildUrl(path, query);
		const requestId = this.generateRequestId();
		const startTime = Date.now();
		const timestamp = new Date().toISOString();

		if (this.debug) {
			console.log(`[DEBUG][${this.category}] ${method} ${path} [${requestId}]`, { body, query });
		}

		const request_headers: Record<string, string> = {
			"Content-Type": "application/json",
			"X-Request-ID": requestId,
			...this.default_headers,
			...headers,
		};

		if (this.auth_mode === "session") {
			request_headers.Authorization = `Bearer jwt:${this.api_key.replace(/^jwt:/, "")}`;
		} else if (this.auth_mode === "key") {
			request_headers.Authorization = `Bearer ${this.api_key}`;
		}

		// Initialize history entry
		const historyEntry: RequestHistoryEntry = {
			timestamp,
			method,
			path,
			options: { ...options, method },
			url,
		};

		try {
			const fetchOptions: RequestInit = {
				method,
				headers: request_headers,
			};

			if (body) {
				fetchOptions.body = JSON.stringify(body);
			}

			if (this.credentials) {
				fetchOptions.credentials = this.credentials;
			} else if (this.auth_mode === "cookie") {
				fetchOptions.credentials = "include";
			}

			const fetcher = this.custom_fetch ?? fetch;
			const response = await fetcher(url, fetchOptions);
			const duration = Date.now() - startTime;

			// Update history entry with response info
			historyEntry.status = response.status;
			historyEntry.duration = duration;

			if (!response.ok) {
				if (this.debug) {
					console.log(`[ERROR][${this.category}] ${method} ${path} [${requestId}] failed`, {
						status: response.status,
						duration: `${String(duration)}ms`,
						body,
						query,
					});
				}

				try {
					// Use centralized error handling
					handleHttpResponse(response);
					await handleResponseError(response);
				} catch (error) {
					// Log error in history and re-throw
					const errorMessage = error instanceof Error ? error.message : "Request failed";
					historyEntry.error = errorMessage;
					this.request_history.add(historyEntry);
					throw error;
				}
			}

			// Success - add to history
			this.request_history.add(historyEntry);

			// Handle response parsing
			const result = await this.read_body(response);

			if (this.debug) {
				console.log(`[INFO][${this.category}] ${method} ${path} [${requestId}] completed`, {
					status: response.status,
					duration: `${String(duration)}ms`,
				});
			}

			// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- generic HTTP-client contract: `T` is the response shape the CALLER declares. Pipelines call sites pass `unknown` and Zod-parse (wire schemas); the remaining ~150 namespaces still trust `T` pending per-call schemas (task_ed8646a5). This is the single cast site.
			return result as T;
		} catch (error) {
			const duration = Date.now() - startTime;

			if (this.debug) {
				console.log(`[ERROR][${this.category}] ${method} ${path} [${requestId}] failed`, {
					url,
					duration: `${String(duration)}ms`,
					error: error instanceof Error ? error.message : String(error),
					body,
					query,
				});
			}

			// If this is already an API error, just re-throw it (already added to history above)
			if (error instanceof ApiError || error instanceof AuthenticationError) {
				throw error;
			}

			// Handle network error
			historyEntry.duration = duration;

			try {
				handleNetworkError(error);
			} catch (networkError) {
				const errorMessage = networkError instanceof Error ? networkError.message : "Unknown network error";
				historyEntry.error = errorMessage;
				this.request_history.add(historyEntry);
				throw networkError;
			}
		}
	}

	public get<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<T> {
		return this.request(path, { ...options, method: "GET" });
	}

	public post<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<T> {
		return this.request(path, { ...options, method: "POST" });
	}

	public patch<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<T> {
		return this.request(path, { ...options, method: "PATCH" });
	}

	public put<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<T> {
		return this.request(path, { ...options, method: "PUT" });
	}

	public delete<T>(path: string, options: Omit<RequestOptions, "method"> = {}): Promise<T> {
		return this.request(path, { ...options, method: "DELETE" });
	}

	public history() {
		return this.request_history;
	}

	public url(): string {
		return this.base_url;
	}

	public headers(): Record<string, string> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};

		if (this.auth_mode === "session") {
			headers.Authorization = `Bearer jwt:${this.api_key.replace(/^jwt:/, "")}`;
		} else if (this.auth_mode === "key") {
			headers["X-API-KEY"] = this.api_key;
		}

		return headers;
	}
}
