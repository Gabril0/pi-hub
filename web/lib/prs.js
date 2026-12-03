const DAY = 86400000;

export const STATUSES = [
	{ key: "open", label: "Open", icon: "●" },
	{ key: "draft", label: "Draft", icon: "◐" },
	{ key: "merged", label: "Merged", icon: "⇣" },
	{ key: "closed", label: "Closed", icon: "✕" },
];

export const CI_STATES = [
	{ key: "failed", label: "Failing" },
	{ key: "pending", label: "Running" },
	{ key: "passed", label: "Passing" },
	{ key: "none", label: "No checks" },
];

export const REVIEW_STATES = [
	{ key: "CHANGES_REQUESTED", label: "Changes requested" },
	{ key: "REVIEW_REQUIRED", label: "Needs review" },
	{ key: "APPROVED", label: "Approved" },
	{ key: "NONE", label: "No review" },
];

export const SORTS = [
	{ key: "attention", label: "Needs attention first" },
	{ key: "oldest", label: "Open longest" },
	{ key: "updated", label: "Recently updated" },
	{ key: "number", label: "PR number" },
];

export const QUICK = [
	{ key: "attention", label: "Need attention", tone: "bad" },
	{ key: "failing", label: "Failing CI", tone: "bad" },
	{ key: "review", label: "Waiting on review", tone: "warn" },
	{ key: "conflicts", label: "Conflicts", tone: "bad" },
	{ key: "stale", label: "Stale", tone: "warn" },
];

export const GROUPS = [
	{ key: "status", label: "Status" },
	{ key: "task", label: "Task" },
	{ key: "none", label: "Nothing" },
];

export const VIEW_KEYS = ["sort", "group"];

export const DEFAULT_FILTERS = { text: "", status: "active", ci: "", review: "", agent: "", repo: "", quick: "", sort: "attention", group: "status" };

export function prStatus(pr) {
	if (pr.state === "MERGED") return "merged";
	if (pr.state === "CLOSED") return "closed";
	return pr.isDraft ? "draft" : "open";
}

export function isActive(pr) {
	return pr.state !== "MERGED" && pr.state !== "CLOSED";
}

function stamp(value) {
	if (typeof value === "number") return value;
	const parsed = Date.parse(value ?? "");
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function openedAt(pr) {
	return stamp(pr.openedAt) ?? stamp(pr.createdAt);
}

export function daysOpen(pr, now = Date.now()) {
	const start = openedAt(pr);
	if (start === undefined) return undefined;
	const end = isActive(pr) ? now : (stamp(pr.mergedAt) ?? stamp(pr.closedAt) ?? now);
	return Math.max(0, Math.floor((end - start) / DAY));
}

export function ageTone(days, staleDays = 7) {
	if (days === undefined) return "unknown";
	if (days >= staleDays) return "stale";
	if (days >= Math.max(1, Math.ceil(staleDays / 2))) return "aging";
	return "fresh";
}

export function ageLabel(pr, now = Date.now()) {
	const days = daysOpen(pr, now);
	if (days === undefined) return "";
	const span = days === 0 ? "less than a day" : days === 1 ? "1 day" : `${days} days`;
	if (pr.state === "MERGED") return `merged after ${span}`;
	if (pr.state === "CLOSED") return `closed after ${span}`;
	return `open for ${span}`;
}

export function isStale(pr, staleDays = 7, now = Date.now()) {
	return isActive(pr) && (daysOpen(pr, now) ?? 0) >= staleDays;
}

export function attentionReasons(pr, staleDays = 7, now = Date.now()) {
	if (!isActive(pr)) return [];
	const reasons = [];
	if (pr.checksState === "failed") reasons.push({ key: "failing", text: "CI is failing", tone: "bad" });
	if (pr.mergeable === "CONFLICTING") reasons.push({ key: "conflicts", text: "has merge conflicts", tone: "bad" });
	if (pr.reviewDecision === "CHANGES_REQUESTED") reasons.push({ key: "changes", text: "changes were requested", tone: "bad" });
	if (isStale(pr, staleDays, now)) reasons.push({ key: "stale", text: `open ${daysOpen(pr, now)} days`, tone: "warn" });
	if (!pr.isDraft && pr.checksState === "passed" && pr.reviewDecision === "APPROVED" && pr.mergeable === "MERGEABLE") reasons.push({ key: "ready", text: "ready to merge", tone: "ok" });
	return reasons;
}

export function needsAttention(pr, staleDays = 7, now = Date.now()) {
	return attentionReasons(pr, staleDays, now).some((reason) => reason.tone !== "ok");
}

export function agentsOf(pr) {
	return pr.sessionIds?.length ? pr.sessionIds : pr.sessionId ? [pr.sessionId] : [];
}

function matchesQuick(pr, quick, staleDays, now) {
	if (!quick) return true;
	if (!isActive(pr)) return false;
	if (quick === "attention") return needsAttention(pr, staleDays, now);
	if (quick === "failing") return pr.checksState === "failed";
	if (quick === "review") return !pr.isDraft && ["REVIEW_REQUIRED", "NONE"].includes(pr.reviewDecision ?? "NONE");
	if (quick === "conflicts") return pr.mergeable === "CONFLICTING";
	if (quick === "stale") return isStale(pr, staleDays, now);
	return true;
}

function matchesStatus(pr, status) {
	if (!status) return true;
	if (status === "active") return isActive(pr);
	if (status === "done") return !isActive(pr);
	return prStatus(pr) === status;
}

export function matchesFilters(pr, filters, { staleDays = 7, now = Date.now() } = {}) {
	const f = { ...DEFAULT_FILTERS, ...filters };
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

function attentionRank(pr, staleDays, now) {
	if (!isActive(pr)) return 4;
	const reasons = attentionReasons(pr, staleDays, now);
	if (reasons.some((r) => r.tone === "bad")) return 0;
	if (reasons.some((r) => r.tone === "warn")) return 1;
	if (reasons.some((r) => r.key === "ready")) return 2;
	return 3;
}

function updatedOf(pr) {
	return stamp(pr.ghUpdatedAt) ?? pr.updatedAt ?? 0;
}

export function sortPrs(prs, sort = "attention", { staleDays = 7, now = Date.now() } = {}) {
	const byUpdated = (a, b) => updatedOf(b) - updatedOf(a);
	const byAge = (a, b) => (daysOpen(b, now) ?? -1) - (daysOpen(a, now) ?? -1) || byUpdated(a, b);
	const compare = {
		attention: (a, b) => attentionRank(a, staleDays, now) - attentionRank(b, staleDays, now) || byAge(a, b),
		oldest: (a, b) => Number(!isActive(a)) - Number(!isActive(b)) || byAge(a, b),
		updated: byUpdated,
		number: (a, b) => a.repo.localeCompare(b.repo) || b.number - a.number,
	}[sort] ?? byUpdated;
	return [...prs].sort(compare);
}

export function quickCounts(prs, { staleDays = 7, now = Date.now() } = {}) {
	return Object.fromEntries(QUICK.map((q) => [q.key, prs.filter((pr) => matchesQuick(pr, q.key, staleDays, now)).length]));
}

export function activeFilterCount(filters) {
	return Object.entries({ ...DEFAULT_FILTERS, ...filters }).filter(([key, value]) => !VIEW_KEYS.includes(key) && value !== DEFAULT_FILTERS[key]).length;
}

export function groupPrs(prs, { staleDays = 7, now = Date.now() } = {}) {
	const groups = { attention: [], active: [], done: [] };
	for (const pr of prs) {
		if (!isActive(pr)) groups.done.push(pr);
		else if (needsAttention(pr, staleDays, now)) groups.attention.push(pr);
		else groups.active.push(pr);
	}
	return groups;
}

const TASK_RANK = { doing: 0, review: 1, todo: 2, done: 3 };

export function groupByTask(prs, tasks, { staleDays = 7, now = Date.now() } = {}) {
	const byKey = new Map();
	for (const pr of prs) {
		const task = pr.taskId ? tasks.get(pr.taskId) : undefined;
		const key = task ? task.id : "";
		if (!byKey.has(key)) byKey.set(key, { key, task, prs: [] });
		byKey.get(key).prs.push(pr);
	}
	const groups = [...byKey.values()].map((group) => ({ ...group, attention: group.prs.filter((pr) => needsAttention(pr, staleDays, now)).length, active: group.prs.filter(isActive).length }));
	const finished = (group) => (!group.task ? 2 : group.task.status === "done" ? 1 : 0);
	return groups.sort((a, b) => finished(a) - finished(b) || b.attention - a.attention || (TASK_RANK[a.task?.status] ?? 2) - (TASK_RANK[b.task?.status] ?? 2) || String(a.task?.title ?? "").localeCompare(String(b.task?.title ?? "")));
}
