export type { NormalizeError, PlatformGroups, PlatformProcessResult, ProcessingError, RawSnapshot } from "../sync";

export type CronResult = {
	/** Accounts actually attempted (synced or failed); gated/interval skips are excluded. */
	processed_accounts: number;
	skipped_accounts: number;
	updated_users: string[];
	failed_accounts: string[];
	timelines_generated: number;
	failed_timelines: string[];
};
