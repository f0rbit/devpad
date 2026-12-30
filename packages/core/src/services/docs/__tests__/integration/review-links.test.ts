/**
 * Every link the review queue and the inbox hand out must open a real page,
 * addressed by the project's slug. The fixture's slug differs from its row id
 * so a path built from the id fails.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline_package, pipeline_run, project, todo_updates, tracker_result } from "@devpad/schema/database/schema";
import { REVIEW_ITEM_KINDS } from "@devpad/schema/validation";
import { create_memory_backend } from "@f0rbit/corpus";
import { eq } from "drizzle-orm";
import { render_templates } from "../../../../../../../scripts/page-routes";
import { digest, inbox } from "../../../inbox/inbox.js";
import { pending_reviews } from "../../reviews.js";
import { request_checkpoint } from "../../signoff.js";
import { push_document } from "../../store.js";
import { create_thread } from "../../threads.js";
import { create_test_db, seed_project, seed_task, seed_user } from "./helpers.js";

const PAGES = join(import.meta.dir, "../../../../../../../apps/main/src/pages");
const SLUG = "links slug?";
const PROJECT_PREFIX = `/project/${encodeURIComponent(SLUG)}`;
const HTML = "<p>The quick brown fox jumps over the lazy dog.</p>";

const templates = render_templates(
	"main",
	[...new Bun.Glob("**/*.astro").scanSync({ cwd: PAGES })].map((path) => ({
		path,
		content: readFileSync(join(PAGES, path), "utf-8"),
	})),
);

const is_page = (path: string): boolean => {
	if (!templates.ok) throw new Error(templates.error.message);
	const { pathname } = new URL(path, "http://pages.test.invalid");
	return templates.value.some((t) => new RegExp(`^${t.template.replace(/:[a-z_]+/g, "[^/]+")}$`).test(pathname));
};

const seed = async () => {
	const db = create_test_db();
	const backend = create_memory_backend();
	const owner_id = (await seed_user(db)).id;
	const project_id = (await seed_project(db, owner_id, { project_id: SLUG })).id;
	const actor = { owner_id, auth_channel: "api" as const };

	const doc = await push_document(db, backend, { project_id, kind: "plan", title: "Plan", html: HTML }, "api");
	if (!doc.ok) throw new Error("push failed");
	const start = HTML.indexOf("brown fox");
	const thread = await create_thread(
		db,
		backend,
		doc.value.id,
		{
			quote: "brown fox",
			prefix: HTML.slice(start - 10, start),
			suffix: HTML.slice(start + 9, start + 19),
			start,
			end: start + 9,
			body: "must fix",
			blocking: true,
		},
		{ author: owner_id, channel: "user" },
	);
	if (!thread.ok) throw new Error("thread failed");

	for (const subject of [
		{ subject_kind: "stage" as const, subject_id: "some-stage" },
		{ subject_kind: "doc_version" as const, subject_id: doc.value.id },
	]) {
		const requested = await request_checkpoint(db, { project_id, ...subject, checkpoint: "plan", blocks: [] }, actor);
		if (!requested.ok) throw new Error("checkpoint request failed");
	}

	const packages = await db.insert(pipeline_package).values({ owner_id, name: "pkg", project_id }).returning();
	await db.insert(pipeline_run).values({
		package_id: packages[0].id,
		version_set_id: "vs",
		shape: "atomic",
		status: "awaiting_approval",
		current_stage: "staging",
		resolved_rollout: { type: "atomic" },
		resolved_gates: {},
	});

	const tracked = await db.insert(tracker_result).values({ project_id, data: [] }).returning();
	await db.insert(todo_updates).values({ project_id, new_id: tracked[0].id, data: [] });

	await seed_task(db, owner_id, { project_id, kind: "human" });

	const reviews = await pending_reviews(db, owner_id, new Set([owner_id]));
	const page = await inbox(db, owner_id);
	if (!reviews.ok || !page.ok) throw new Error("reading the queues failed");
	return {
		db,
		owner_id,
		project_id,
		reviews: reviews.value,
		urls: page.value.items.flatMap((i) => (i.task === null ? [] : [i.task.url])),
	};
};

describe("queue links open real pages by slug", () => {
	let queues: Awaited<ReturnType<typeof seed>>;

	beforeAll(async () => {
		queues = await seed();
	});

	test("the fixture produces every review kind", () => {
		expect([...new Set(queues.reviews.map((i) => i.kind))].toSorted()).toEqual([...REVIEW_ITEM_KINDS].toSorted());
	});

	test("every review path is a page under the slug", () => {
		const broken = queues.reviews.filter((i) => !i.path.startsWith(`${PROJECT_PREFIX}/`) || !is_page(i.path));
		expect(broken.map((i) => [i.kind, i.path])).toEqual([]);
	});

	test("every inbox task url is a page under the slug", () => {
		expect(queues.urls.length).toBeGreaterThan(0);
		expect(queues.urls.filter((url) => !url.startsWith(`${PROJECT_PREFIX}/`) || !is_page(url))).toEqual([]);
	});
});

describe("a stage sign-off links to where it can be decided", () => {
	test("the subject task while it has a checkpoint card, otherwise the approval task", async () => {
		const { db, owner_id, project_id } = await seed();
		const staged = await seed_task(db, owner_id, { project_id, stage: "plan" });
		const unstaged = await seed_task(db, owner_id, { project_id });
		const approvals: string[] = [];
		for (const subject of [staged, unstaged]) {
			const requested = await request_checkpoint(
				db,
				{ project_id, subject_kind: "stage", subject_id: subject.id, checkpoint: "plan", blocks: [] },
				{ owner_id, auth_channel: "api" },
			);
			if (!requested.ok) throw new Error("checkpoint request failed");
			approvals.push(requested.value.signoff.task_id);
		}

		const reviews = await pending_reviews(db, owner_id, new Set([owner_id]));
		const path_for = (task_id: string) =>
			reviews.ok ? reviews.value.find((item) => item.task_id === task_id)?.path : undefined;

		expect(path_for(approvals[0])?.endsWith(`?node=${staged.id}`)).toBe(true);
		expect(path_for(approvals[1])?.endsWith(`?node=${approvals[1]}`)).toBe(true);
	});
});

describe("a deleted project's rows leave every queue, since its pages 404", () => {
	for (const [name, gone] of [
		["soft-deleted", { deleted: true }],
		["visibility DELETED", { visibility: "DELETED" as const }],
	] as const) {
		test(name, async () => {
			const { db, owner_id, project_id } = await seed();
			await db.update(project).set(gone).where(eq(project.id, project_id));

			const reviews = await pending_reviews(db, owner_id, new Set([owner_id]));
			expect(reviews.ok && reviews.value.map((i) => i.kind)).toEqual([]);
			const page = await inbox(db, owner_id);
			expect(page.ok && page.value.items.map((i) => i.key)).toEqual([]);
			const groups = await digest(db, owner_id);
			expect(groups.ok && Object.values(groups.value).flat()).toEqual([]);
		});
	}
});
