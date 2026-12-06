import { try_catch_async } from "@f0rbit/corpus";
import { createLogger } from "../../../utils/logger";
import type { AppContext } from "../context";
import type { ProviderFactory } from "../platforms/types";
import { type AccountWithUser, connection } from "../services/connections";
import { type ProcessingError, processAccount, userTimeline } from "../sync";
import type { CronResult } from "./types";

export {
	createMerger,
	defaultStats,
	formatFetchError,
	type MergeResult,
	type PlatformProvider,
	type ProcessError,
	type ProcessResult,
	type StoreConfig,
	type StoreStats,
	storeMeta,
	storeWithMerge,
} from "./platform-processor";
export { type GitHubProcessResult, processGitHubAccount } from "./processors/github";
export { processRedditAccount, type RedditProcessResult } from "./processors/reddit";
export { processTwitterAccount, type TwitterProcessResult } from "./processors/twitter";
export type { CronResult, PlatformGroups, RawSnapshot } from "./types";
export type { ProviderFactory };

export { userTimeline, processAccount };

const log = createLogger("cron");

const groupAccountsByUser = (accountsWithUsers: AccountWithUser[]): Map<string, AccountWithUser[]> => {
	const userAccounts = new Map<string, AccountWithUser[]>();
	for (const account of accountsWithUsers) {
		const existing = userAccounts.get(account.user_id) ?? [];
		existing.push(account);
		userAccounts.set(account.user_id, existing);
	}
	return userAccounts;
};

type AccountRun = { account_id: string; outcome: "synced" | "skipped" | "failed" };

// Results are per account: a skipped account (rate-limit gate / fetch
// interval) is neither processed nor failed, and a thrown processor is a
// failure, never silently dropped.
const runAccount = async (ctx: AppContext, account: AccountWithUser): Promise<AccountRun> => {
	const result = await try_catch_async(
		() => processAccount(ctx, account),
		(e): ProcessingError => ({ kind: "exception", message: String(e) }),
	);
	if (!result.ok) {
		log.error("Account processing threw", { account_id: account.id, error: result.error.message });
		return { account_id: account.id, outcome: "failed" };
	}
	const processed = result.value;
	if (!processed.ok) {
		log.error("Account processing failed", { account_id: account.id, error: processed.error });
		return { account_id: account.id, outcome: "failed" };
	}
	return { account_id: account.id, outcome: processed.value.status };
};

export async function handleCron(ctx: AppContext): Promise<CronResult> {
	log.info("Cron job starting");

	const result: CronResult = {
		processed_accounts: 0,
		skipped_accounts: 0,
		updated_users: [],
		failed_accounts: [],
		timelines_generated: 0,
		failed_timelines: [],
	};

	const accountsWithUsers = await connection.activeAll(ctx.db);
	const userAccounts = groupAccountsByUser(accountsWithUsers);

	log.info("Processing accounts", { total: accountsWithUsers.length, users: userAccounts.size });

	const updatedUsers = new Set<string>();

	for (const [userId, userAccountsList] of userAccounts) {
		const runs = await Promise.all(userAccountsList.map((account) => runAccount(ctx, account)));
		for (const run of runs) {
			if (run.outcome === "skipped") {
				result.skipped_accounts++;
				continue;
			}
			result.processed_accounts++;
			if (run.outcome === "failed") result.failed_accounts.push(run.account_id);
			else updatedUsers.add(userId);
		}
	}

	const regen = await userTimeline.regenerateMany(ctx, updatedUsers);
	result.timelines_generated = regen.generated.length;
	result.failed_timelines = regen.failed;
	result.updated_users = Array.from(updatedUsers);

	log.info("Cron job completed", {
		processed: result.processed_accounts,
		skipped: result.skipped_accounts,
		timelines: result.timelines_generated,
		updated_users: result.updated_users.length,
		failed: result.failed_accounts.length,
		failed_timelines: result.failed_timelines.length,
	});

	return result;
}
