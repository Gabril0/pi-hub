import type { PullRequest, Task } from "../../hub/types.ts";

const DAY = 86400000;

export type PrInput = Pick<PullRequest, "state"> & Partial<PullRequest>;
export type PrStatus = "open" | "draft" | "merged" | "closed";
export type Tone = "ok" | "warn" | "bad";

export interface Option {
	key: string;
	label: string;
}

export interface Reason {
	key: string;
	text: string;
	tone: Tone;
}

export interface Filters {
	text: string;
	status: string;
	ci: string;
	review: string;
	agent: string;
	repo: string;
	quick: string;
	sort: string;
	group: string;
}

export interface PrOptions {
	staleDays?: number;
	now?: number;
}

export interface TaskGroup<T extends PrInput> {
	key: string;
	task: Task | undefined;
	prs: T[];
	attention: number;
	active: number;
}

export const STATUSES: { key: PrStatus; label: string; icon: string }[] = [
	{ key: "open", label: "Open", icon: "●" },
	{ key: "draft", label: "Draft", icon: "◐" },
	{ key: "merged", label: "Merged", icon: "⇣" },
	{ key: "closed", label: "Closed", icon: "✕" },
];

export const CI_STATES: Option[] = [
	{ key: "failed", label: "Failing" },
	{ key: "pending", label: "Running" },
	{ key: "passed", label: "Passing" },
	{ key: "none", label: "No checks" },
];

export const REVIEW_STATES: Option[] = [
	{ key: "CHANGES_REQUESTED", label: "Changes requested" },
	{ key: "REVIEW_REQUIRED", label: "Needs review" },
	{ key: "APPROVED", label: "Approved" },
	{ key: "NONE", label: "No review" },
];

export const SORTS: Option[] = [
	{ key: "attention", label: "Needs attention first" },
	{ key: "oldest", label: "Open longest" },
	{ key: "updated", label: "Recently updated" },
	{ key: "number", label: "PR number" },
];

export const QUICK: (Option & { tone: Tone })[] = [
	{ key: "attention", label: "Need attention", tone: "bad" },
	{ key: "failing", label: "Failing CI", tone: "bad" },
	{ key: "review", label: "Waiting on review", tone: "warn" },
	{ key: "conflicts", label: "Conflicts", tone: "bad" },
	{ key: "stale", label: "Stale", tone: "warn" },
];

export const GROUPS: Option[] = [
	{ key: "status", label: "Status" },
	{ key: "task", label: "Task" },
	{ key: "none", label: "Nothing" },
];

export const VIEW_KEYS: string[] = ["sort", "group"];

export const DEFAULT_FILTERS: Filters = { text: "", status: "active", ci: "", review: "", agent: "", repo: "", quick: "", sort: "attention", group: "status" };

export function prStatus(pr: PrInput): PrStatus {
	if (pr.state === "MERGED") return "merged";
	if (pr.state === "CLOSED") return "closed";
	return pr.isDraft ? "draft" : "open";
}

export function isActive(pr: PrInput): boolean {
	return pr.state !== "MERGED" && pr.state !== "CLOSED";
}

function stamp(value: string | number | undefined): number | undefined {
	if (typeof value === "number") return value;
	const parsed = Date.parse(value ?? "");
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function openedAt(pr: PrInput): number | undefined {
	return stamp(pr.openedAt) ?? stamp(pr.createdAt);
}

export function daysOpen(pr: PrInput, now = Date.now()): number | undefined {
	const start = openedAt(pr);
	if (start === undefined) return undefined;
	const end = isActive(pr) ? now : (stamp(pr.mergedAt) ?? stamp(pr.closedAt) ?? now);
	return Math.max(0, Math.floor((end - start) / DAY));
}

export function ageTone(days: number | undefined, staleDays = 7): "unknown" | "stale" | "aging" | "fresh" {
	if (days === undefined) return "unknown";
	if (days >= staleDays) return "stale";
	if (days >= Math.max(1, Math.ceil(staleDays / 2))) return "aging";
	return "fresh";
}

export function ageLabel(pr: PrInput, now = Date.now()): string {
	const days = daysOpen(pr, now);
	if (days === undefined) return "";
	const span = days === 0 ? "less than a day" : days === 1 ? "1 day" : `${days} days`;
	if (pr.state === "MERGED") return `merged after ${span}`;
	if (pr.state === "CLOSED") return `closed after ${span}`;
	return `open for ${span}`;
}

export function isStale(pr: PrInput, staleDays = 7, now = Date.now()): boolean {
	return isActive(pr) && (daysOpen(pr, now) ?? 0) >= staleDays;
}

export function attentionReasons(pr: PrInput, staleDays = 7, now = Date.now()): Reason[] {
	if (!isActive(pr)) return [];
	const reasons: Reason[] = [];
	if (pr.checksState === "failed") reasons.push({ key: "failing", text: "CI is failing", tone: "bad" });
	if (pr.mergeable === "CONFLICTING") reasons.push({ key: "conflicts", text: "has merge conflicts", tone: "bad" });
	if (pr.reviewDecision === "CHANGES_REQUESTED") reasons.push({ key: "changes", text: "changes were requested", tone: "bad" });
	if (isStale(pr, staleDays, now)) reasons.push({ key: "stale", text: `open ${daysOpen(pr, now)} days`, tone: "warn" });
	if (!pr.isDraft && pr.checksState === "passed" && pr.reviewDecision === "APPROVED" && pr.mergeable === "MERGEABLE") reasons.push({ key: "ready", text: "ready to merge", tone: "ok" });
	return reasons;
}

export function needsAttention(pr: PrInput, staleDays = 7, now = Date.now()): boolean {
	return attentionReasons(pr, staleDays, now).some((reason) => reason.tone !== "ok");
}

export function agentsOf(pr: PrInput): string[] {
	return pr.sessionIds?.length ? pr.sessionIds : pr.sessionId ? [pr.sessionId] : [];
}

function matchesQuick(pr: PrInput, quick: string, staleDays: number, now: number): boolean {
	if (!quick) return true;
	if (!isActive(pr)) return false;
	if (quick === "attention") return needsAttention(pr, staleDays, now);
	if (quick === "failing") return pr.checksState === "failed";
	if (quick === "review") return !pr.isDraft && ["REVIEW_REQUIRED", "NONE"].includes(pr.reviewDecision ?? "NONE");
	if (quick === "conflicts") return pr.mergeable === "CONFLICTING";
	if (quick === "stale") return isStale(pr, staleDays, now);
	return true;
}

function matchesStatus(pr: PrInput, status: string): boolean {
	if (!status) return true;
	if (status === "active") return isActive(pr);
	if (status === "done") return !isActive(pr);
	return prStatus(pr) === status;
}

export function matchesFilters(pr: PrInput, filters: Partial<Filters>, { staleDays = 7, now = Date.now() }: PrOptions = {}): boolean {
	const f: Filters = { ...DEFAULT_FILTERS, ...filters };
	if (!matchesStatus(pr, f.status)) return false;
	if (f.ci && (pr.checksState ?? "none") !== f.ci) return false;
	if (f.review && (pr.reviewDecision || "NONE") !== f.review) return false;
	if (f.agent && !agentsOf(pr).includes(f.agent)) return false;
	if (f.repo && pr.repo !== f.repo) return false;
	if (!matchesQuick(pr, f.quick, staleDays, now)) return false;
	const text = f.text.trim().toLowerCase();
	if (text) {
		const haystack = [pr.title, pr.repo, `#${pr.number}`, pr.head, pr.base, pr.author, ...(pr.labels ?? []).map((l) => l.name)].join(" ").toLowerCase();
		if (!text.split(/\s+/).every((word) => haystack.includes(word))) return false;
	}
	return true;
}

function attentionRank(pr: PrInput, staleDays: number, now: number): number {
	if (!isActive(pr)) return 4;
	const reasons = attentionReasons(pr, staleDays, now);
	if (reasons.some((r) => r.tone === "bad")) return 0;
	if (reasons.some((r) => r.tone === "warn")) return 1;
	if (reasons.some((r) => r.key === "ready")) return 2;
	return 3;
}

function updatedOf(pr: PrInput): number {
	return stamp(pr.ghUpdatedAt) ?? pr.updatedAt ?? 0;
}

export function sortPrs<T extends PrInput>(prs: T[], sort = "attention", { staleDays = 7, now = Date.now() }: PrOptions = {}): T[] {
	type Compare = (a: T, b: T) => number;
	const byUpdated: Compare = (a, b) => updatedOf(b) - updatedOf(a);
	const byAge: Compare = (a, b) => (daysOpen(b, now) ?? -1) - (daysOpen(a, now) ?? -1) || byUpdated(a, b);
	const compares: Record<string, Compare> = {
		attention: (a, b) => attentionRank(a, staleDays, now) - attentionRank(b, staleDays, now) || byAge(a, b),
		oldest: (a, b) => Number(!isActive(a)) - Number(!isActive(b)) || byAge(a, b),
		updated: byUpdated,
		number: (a, b) => String(a.repo ?? "").localeCompare(String(b.repo ?? "")) || (b.number ?? 0) - (a.number ?? 0),
	};
	const compare = compares[sort] ?? byUpdated;
	return [...prs].sort(compare);
}

export function quickCounts(prs: PrInput[], { staleDays = 7, now = Date.now() }: PrOptions = {}): Record<string, number> {
	return Object.fromEntries(QUICK.map((q) => [q.key, prs.filter((pr) => matchesQuick(pr, q.key, staleDays, now)).length]));
}

export function activeFilterCount(filters: Partial<Filters>): number {
	const merged: Filters = { ...DEFAULT_FILTERS, ...filters };
	return (Object.keys(merged) as (keyof Filters)[]).filter((key) => !VIEW_KEYS.includes(key) && merged[key] !== DEFAULT_FILTERS[key]).length;
}

export function groupPrs<T extends PrInput>(prs: T[], { staleDays = 7, now = Date.now() }: PrOptions = {}): { attention: T[]; active: T[]; done: T[] } {
	const groups: { attention: T[]; active: T[]; done: T[] } = { attention: [], active: [], done: [] };
	for (const pr of prs) {
		if (!isActive(pr)) groups.done.push(pr);
		else if (needsAttention(pr, staleDays, now)) groups.attention.push(pr);
		else groups.active.push(pr);
	}
	return groups;
}

const TASK_RANK: Record<string, number> = { doing: 0, review: 1, todo: 2, done: 3 };

export function groupByTask<T extends PrInput>(prs: T[], tasks: Map<string, Task>, { staleDays = 7, now = Date.now() }: PrOptions = {}): TaskGroup<T>[] {
	const byKey = new Map<string, { key: string; task: Task | undefined; prs: T[] }>();
	for (const pr of prs) {
		const task = pr.taskId ? tasks.get(pr.taskId) : undefined;
		const key = task ? task.id : "";
		const group = byKey.get(key) ?? { key, task, prs: [] };
		group.prs.push(pr);
		byKey.set(key, group);
	}
	const groups: TaskGroup<T>[] = [...byKey.values()].map((group) => ({ ...group, attention: group.prs.filter((pr) => needsAttention(pr, staleDays, now)).length, active: group.prs.filter((pr) => isActive(pr)).length }));
	const finished = (group: TaskGroup<T>): number => (!group.task ? 2 : group.task.status === "done" ? 1 : 0);
	const rank = (group: TaskGroup<T>): number => (group.task ? (TASK_RANK[group.task.status] ?? 2) : 2);
	return groups.sort((a, b) => finished(a) - finished(b) || b.attention - a.attention || rank(a) - rank(b) || String(a.task?.title ?? "").localeCompare(String(b.task?.title ?? "")));
}
