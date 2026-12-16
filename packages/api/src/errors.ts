export class ApiError extends Error {
	readonly code?: string;
	readonly statusCode?: number;
	/**
	 * The parsed JSON error body, when the server sent one — typed error
	 * envelopes (`repo_not_installed` etc.) surface through it instead of
	 * being flattened into the message string.
	 */
	readonly details?: Record<string, unknown>;

	constructor(
		message: string,
		options: {
			code?: string;
			statusCode?: number;
			details?: Record<string, unknown>;
		} = {},
	) {
		super(message);
		this.name = "ApiError";
		this.code = options.code ?? undefined;
		this.statusCode = options.statusCode ?? undefined;
		this.details = options.details ?? undefined;
	}

	static fromResponse(response: Response): ApiError {
		return new ApiError(`API request failed: ${response.statusText}`, {
			statusCode: response.status,
		});
	}
}

export class AuthenticationError extends ApiError {
	constructor(message: string = "Authentication failed") {
		super(message, { code: "AUTHENTICATION_ERROR", statusCode: 401 });
	}
}

export class NetworkError extends ApiError {
	constructor(message: string = "Network request failed") {
		super(message, { code: "NETWORK_ERROR" });
	}
}

export class ValidationError extends ApiError {
	constructor(message: string = "Validation failed") {
		super(message, { code: "VALIDATION_ERROR", statusCode: 400 });
	}
}
