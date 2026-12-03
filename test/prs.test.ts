import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequest, Task } from "../hub/types.ts";
import type { Filters, PrInput } from "../web/lib/prs.ts";
import { toPr } from "../hub/github.ts";
import { activeFilterCount, ageLabel, ageTone, attentionReasons, daysOpen, groupByTask, groupPrs, matchesFilters, needsAttention, prStatus, quickCounts, sortPrs } from "../web/lib/prs.ts";

const DAY = 86400000;
const NOW = Date.parse("2026-12-03T12:00:00Z");
const pr = (over: Partial<PullRequest> = {}): PrInput & { number: number } => ({ id: `pr_${over.number ?? 1}`, repo: "acme/api", number: 1, title: "feat: thing", state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", checksState: "passed", head: "feat/thing", base: "main", openedAt: new Date(NOW - 2 * DAY).toISOString(), sessionIds: ["a"], ...over });

test("toPr keeps the opening date, size, author and labels from gh", () => {
	const raw = { number: 4, title: "t", url: "u", state: "OPEN", createdAt: "2026-11-01T00:00:00Z", additions: 12, deletions: 3, changedFiles: 2, author: { login: "octo" }, labels: [{ name: "bug", color: "d73a4a", id: "x" }], statusCheckRollup: [] };
	const out = toPr(raw, "acme/api");
	assert.equal(out.openedAt, "2026-11-01T00:00:00Z");
	assert.deepEqual([out.additions, out.deletions, out.changedFiles, out.author], [12, 3, 2, "octo"]);
	assert.deepEqual(out.labels, [{ name: "bug", color: "d73a4a" }]);
});

test("days open counts from GitHub's date and stops when the PR is merged or closed", () => {
	assert.equal(daysOpen(pr(), NOW), 2);
	assert.equal(daysOpen(pr({ openedAt: undefined, createdAt: NOW - 5 * DAY }), NOW), 5);
	assert.equal(daysOpen(pr({ openedAt: undefined, createdAt: undefined }), NOW), undefined);
	const merged = pr({ state: "MERGED", openedAt: new Date(NOW - 10 * DAY).toISOString(), mergedAt: new Date(NOW - 7 * DAY).toISOString() });
	assert.equal(daysOpen(merged, NOW), 3);
	assert.equal(ageLabel(merged, NOW), "merged after 3 days");
	assert.equal(ageLabel(pr({ openedAt: new Date(NOW - 3600000).toISOString() }), NOW), "open for less than a day");
});

test("age tone turns from fresh to aging to stale around the stale threshold", () => {
	assert.equal(ageTone(1, 7), "fresh");
	assert.equal(ageTone(4, 7), "aging");
	assert.equal(ageTone(7, 7), "stale");
	assert.equal(ageTone(undefined, 7), "unknown");
	assert.equal(ageTone(1, 2), "aging");
});

test("status separates drafts from open PRs", () => {
	assert.equal(prStatus(pr()), "open");
	assert.equal(prStatus(pr({ isDraft: true })), "draft");
	assert.equal(prStatus(pr({ state: "MERGED" })), "merged");
	assert.equal(prStatus(pr({ state: "CLOSED" })), "closed");
});

test("attention reasons name what is wrong and spot a PR that is ready to merge", () => {
	const broken = pr({ checksState: "failed", mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED", openedAt: new Date(NOW - 9 * DAY).toISOString() });
	assert.deepEqual(attentionReasons(broken, 7, NOW).map((r) => r.key), ["failing", "conflicts", "changes", "stale"]);
	const ready = pr({ reviewDecision: "APPROVED" });
	assert.deepEqual(attentionReasons(ready, 7, NOW).map((r) => r.key), ["ready"]);
	assert.equal(needsAttention(ready, 7, NOW), false);
	assert.deepEqual(attentionReasons(pr({ state: "MERGED", checksState: "failed" }), 7, NOW), []);
});

test("filters combine status, CI, review, agent, repo, quick filter and text", () => {
	const prs = [
		pr({ number: 1, checksState: "failed", title: "fix: login loop" }),
		pr({ number: 2, isDraft: true, sessionIds: ["b"], repo: "acme/web", labels: [{ name: "ui" }] }),
		pr({ number: 3, state: "MERGED" }),
		pr({ number: 4, reviewDecision: "APPROVED", openedAt: new Date(NOW - 20 * DAY).toISOString() }),
	];
	const ids = (filters: Partial<Filters>): (number | undefined)[] => prs.filter((p) => matchesFilters(p, filters, { staleDays: 7, now: NOW })).map((p) => p.number);
	assert.deepEqual(ids({}), [1, 2, 4]);
	assert.deepEqual(ids({ status: "" }), [1, 2, 3, 4]);
	assert.deepEqual(ids({ status: "draft" }), [2]);
	assert.deepEqual(ids({ status: "done" }), [3]);
	assert.deepEqual(ids({ ci: "failed" }), [1]);
	assert.deepEqual(ids({ review: "APPROVED" }), [4]);
	assert.deepEqual(ids({ agent: "b" }), [2]);
	assert.deepEqual(ids({ repo: "acme/web" }), [2]);
	assert.deepEqual(ids({ quick: "stale" }), [4]);
	assert.deepEqual(ids({ quick: "review" }), [1]);
	assert.deepEqual(ids({ text: "LOGIN" }), [1]);
	assert.deepEqual(ids({ text: "ui web" }), [2]);
	assert.deepEqual(ids({ text: "#4" }), [4]);
	assert.deepEqual(quickCounts(prs, { staleDays: 7, now: NOW }), { attention: 2, failing: 1, review: 1, conflicts: 0, stale: 1 });
	assert.equal(activeFilterCount({ ci: "failed", text: "x", sort: "oldest" }), 2);
	assert.equal(activeFilterCount({}), 0);
});

test("sorting puts broken PRs first, then stale, then ready, and groups split them", () => {
	const prs = [
		pr({ number: 1 }),
		pr({ number: 2, reviewDecision: "APPROVED" }),
		pr({ number: 3, openedAt: new Date(NOW - 30 * DAY).toISOString() }),
		pr({ number: 4, checksState: "failed" }),
		pr({ number: 5, state: "CLOSED" }),
	];
	assert.deepEqual(sortPrs(prs, "attention", { staleDays: 7, now: NOW }).map((p) => p.number), [4, 3, 2, 1, 5]);
	assert.deepEqual(sortPrs(prs, "oldest", { staleDays: 7, now: NOW })[0].number, 3);
	const groups = groupPrs(prs, { staleDays: 7, now: NOW });
	assert.deepEqual([groups.attention.length, groups.active.length, groups.done.length], [2, 2, 1]);
});

test("grouping by task puts active tasks first, busiest first, and PRs without a task last", () => {
	const tasks = new Map<string, Task>([
		["t1", { id: "t1", title: "Release SDK", status: "done", createdAt: NOW }],
		["t2", { id: "t2", title: "Bump api", status: "doing", createdAt: NOW }],
		["t3", { id: "t3", title: "Badge", status: "doing", createdAt: NOW }],
		["t4", { id: "t4", title: "Staging", status: "todo", createdAt: NOW }],
	]);
	const prs = [
		pr({ number: 1, taskId: "t1", state: "MERGED" }),
		pr({ number: 2, taskId: "t2" }),
		pr({ number: 3, taskId: "t3", checksState: "failed" }),
		pr({ number: 4, taskId: "t3", state: "CLOSED" }),
		pr({ number: 5, taskId: "t4" }),
		pr({ number: 6 }),
		pr({ number: 7, taskId: "gone" }),
	];
	const groups = groupByTask(prs, tasks, { staleDays: 7, now: NOW });
	assert.deepEqual(groups.map((g) => g.key), ["t3", "t2", "t4", "t1", ""]);
	assert.deepEqual(groups[0].prs.map((p) => p.number), [3, 4]);
	assert.deepEqual([groups[0].attention, groups[0].active], [1, 1]);
	assert.deepEqual(groups.at(-1)?.prs.map((p) => p.number), [6, 7]);
	assert.equal(activeFilterCount({ group: "task", sort: "oldest" }), 0);
});
