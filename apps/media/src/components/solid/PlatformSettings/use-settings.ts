import { err, ok, type Result } from "@f0rbit/corpus";
import { type Optimistic, use_optimistic } from "@devpad/core/ui";
import { run_task } from "@/lib/run-task";
import { getClient } from "@/utils/client";

export type SettingValue = boolean | string[];

export type SettingsProps = {
	accountId: string;
	settings: Record<string, unknown> | null;
	onUpdate: () => void;
};

export type ConnectionSettings = Optimistic<string, SettingValue, string> & {
	flag: (key: string) => boolean;
	list: (key: string) => string[];
	/** Write `update(current)` for one key, reporting a rejected promise through `run_task`. */
	update: (key: string, update: (current: SettingValue) => SettingValue) => void;
};

const is_string_list = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === "string");

const stored = (value: unknown): SettingValue | undefined => {
	if (typeof value === "boolean") return value;
	if (is_string_list(value)) return value;
	return undefined;
};

/**
 * One optimistic writer per setting key for a connection's settings blob (house
 * pattern 5). A write sends the stored settings plus every in-flight value, so
 * concurrent toggles on different keys can't clobber each other; a failed write
 * reverts that key and exposes `error(key)` for its SettingRow.
 */
export function use_connection_settings(
	props: SettingsProps,
	defaults: Record<string, SettingValue>,
	component: string,
): ConnectionSettings {
	const in_flight = (): Record<string, SettingValue> =>
		Object.fromEntries(
			Object.keys(defaults).flatMap((key) => {
				const value = save.value(key);
				return save.pending(key) && value !== undefined ? [[key, value]] : [];
			}),
		);

	const write = async (key: string, next: SettingValue): Promise<Result<SettingValue, string>> => {
		const result = await getClient().media.connections.settings.update(props.accountId, {
			...props.settings,
			...in_flight(),
			[key]: next,
		});
		if (!result.ok) return err(result.error.message);
		props.onUpdate();
		return ok(next);
	};

	const save = use_optimistic<string, SettingValue, string>(
		(key) => stored(props.settings?.[key]) ?? defaults[key],
		write,
	);

	const flag = (key: string): boolean => save.value(key) === true;
	const list = (key: string): string[] => {
		const value = save.value(key);
		return is_string_list(value) ? value : [];
	};
	const update = (key: string, next: (current: SettingValue) => SettingValue) => {
		run_task(save.run(key, next), { component, action: `set-${key}` });
	};

	return { ...save, flag, list, update };
}
