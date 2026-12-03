import { changeComplexity } from "./change-diagram.ts";
import type { HubConfig, Review, Risk, Session, TestRun } from "./types.ts";

export type RiskInput = Partial<Pick<Review, "revisions" | "stats" | "evidence" | "conflicts" | "lockedBy" | "path" | "oldContent">>;

export interface ApprovalStats {
	decided: number;
	approved: number;
	denied: number;
	rate: number;
}

export interface ToolError {
	toolName?: string;
	text?: string;
	at?: number;
}

export interface RankableNote {
	where?: string;
	fromUser?: boolean;
	stale?: boolean;
}

export type DoneGate = { status: "done" } | { status: "review"; reason: string } | { reject: string };

type OverlayReview = Pick<Review, "id" | "sessionId" | "status" | "absPath" | "createdAt" | "revisions">;

const QUIET_PATH = /(^|\/)(tests?|__tests__|spec|docs?)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py|rs)$|(^|\/)test_[^/]+\.py$|\.(md|mdx|txt|rst)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock)$/i;

export const NEEDS_YOU = new Set(["review", "question", "conflict", "changeset", "stuck", "stalled", "budget"]);

export function needsYou(kind: string): boolean {
	return NEEDS_YOU.has(kind);
}

export function reviewRisk(review: RiskInput): Risk {
	const latest = review.revisions?.at(-1)?.content ?? "";
	const changed = (review.stats?.added ?? 0) + (review.stats?.removed ?? 0);
	const reasons: string[] = [];
	let score = 0;
	if (review.evidence?.status === "failed") {
		score += 3;
		reasons.push("tests fail with this change");
	}
	if (review.conflicts?.length) {
		score += 2;
		reasons.push("another agent touched this file");
	}
	if (review.lockedBy) {
		score += 1;
		reasons.push("waits for another agent's change to the same file");
	}
	const shape = changeComplexity([{ path: review.path ?? "", before: review.oldContent ?? "", after: latest }]);
	const wires = shape.reasons.find((reason) => reason.includes("connection"));
	if (wires) {
		score += 2;
		reasons.push(wires);
	}
	if (changed > 120) {
		score += 2;
		reasons.push(`${changed} changed lines`);
	} else if (changed > 40) {
		score += 1;
		reasons.push(`${changed} changed lines`);
	}
	if (QUIET_PATH.test(String(review.path ?? "").replace(/\\/g, "/"))) {
		score -= 1;
		reasons.push("tests, docs or a lockfile");
	}
	if (review.evidence?.status === "passed") {
		score -= 1;
		reasons.push("tests pass with this change");
	}
	return { level: score >= 3 ? "high" : score >= 1 ? "medium" : "low", score, reasons };
}

export function approvalStats(reviews: Pick<Review, "sessionId" | "auto" | "status" | "decidedAt" | "partial">[], sessionId: string, limit = 12): ApprovalStats {
	const decided = reviews
		.filter((review) => review.sessionId === sessionId && !review.auto && ["approved", "denied"].includes(review.status))
		.sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
		.slice(0, limit);
	const approved = decided.filter((review) => review.status === "approved" && !review.partial).length;
	return { decided: decided.length, approved, denied: decided.filter((review) => review.status === "denied").length, rate: decided.length ? approved / decided.length : 0 };
}

export function bufferDepth(stats: ApprovalStats, enabled = true, adaptive = true): number {
	if (!enabled) return 1;
	if (!adaptive) return 2;
	if (stats.decided >= 4 && stats.denied / stats.decided >= 0.4) return 1;
	if (stats.decided >= 8 && stats.rate >= 0.9) return 3;
	return 2;
}

export function trustActive(session: Pick<Session, "trust" | "trustUntil"> | undefined, now = Date.now()): boolean {
	return session?.trust === "auto" && (!session.trustUntil || now < session.trustUntil);
}

export function earnsTrust(review: RiskInput & Pick<Review, "auto">, stats: ApprovalStats, rules: Partial<HubConfig["review"]["earnedTrust"]> = {}): boolean {
	if (rules.enabled === false || review.auto) return false;
	const changed = (review.stats?.added ?? 0) + (review.stats?.removed ?? 0);
	return review.evidence?.status === "passed" && reviewRisk(review).level === "low" && changed <= (rules.maxLines ?? 20) && stats.decided >= (rules.minDecisions ?? 8) && stats.rate >= (rules.minRate ?? 0.9);
}

export function repeatedFailure<T extends ToolError>(errors: T[], times = 3): T | undefined {
	if (errors.length < times) return undefined;
	const recent = errors.slice(-times);
	const key = (error: ToolError): string => `${error.toolName}|${String(error.text ?? "").slice(0, 80)}`;
	const first = recent[0];
	return first && recent.every((error) => key(error) === key(first)) ? first : undefined;
}

export function doneGate(runs: Pick<TestRun, "status" | "source" | "createdAt" | "command" | "summary">[]): DoneGate {
	const latest = runs.filter((run) => run.status !== "running" && run.source !== "sandbox").sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
	if (!latest) return { status: "review", reason: "no test run was recorded for this task" };
	if (latest.status !== "passed") return { reject: `the latest test run (${latest.command}) is ${latest.status} with ${latest.summary?.failed ?? "some"} failing` };
	return { status: "done" };
}

export function rankNotes<T extends RankableNote>(notes: T[], { files = [], text = "" }: { files?: string[]; text?: string } = {}): T[] {
	const touched = files.map((file) => String(file).replace(/\\/g, "/").toLowerCase());
	const words = String(text).toLowerCase();
	const score = (note: RankableNote): number => {
		const where = String(note.where ?? "").toLowerCase();
		let value = 0;
		if (note.fromUser) value += 4;
		if (where && touched.some((file) => file.endsWith(`/${where}`) || file.endsWith(where) || file.includes(`/${where}/`))) value += 6;
		if (where && where !== "workspace" && words.includes(where.split("/").pop() ?? where)) value += 3;
		if (note.stale) value -= 2;
		return value;
	};
	return notes.map((note, index) => ({ note, index, value: score(note) })).sort((a, b) => b.value - a.value || a.index - b.index).map(({ note }) => note);
}

export function sandboxOverlay(reviews: OverlayReview[], review: OverlayReview): { absPath: string; content: string }[] {
	const chain = reviews
		.filter((item) => item.sessionId === review.sessionId && ["pending", "thinking", "buffered"].includes(item.status) && (item.createdAt ?? 0) <= (review.createdAt ?? 0))
		.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
	if (!chain.includes(review)) chain.push(review);
	const files = new Map<string, string>();
	for (const item of chain) files.set(item.absPath, item.revisions?.at(-1)?.content ?? "");
	return [...files.entries()].map(([absPath, content]) => ({ absPath, content }));
}

export function newestPending<T extends Pick<Review, "sessionId" | "status" | "createdAt" | "snippetOnly">>(reviews: T[], sessionId: string): T | undefined {
	return reviews
		.filter((item) => item.sessionId === sessionId && ["pending", "thinking", "buffered"].includes(item.status) && !item.snippetOnly)
		.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
}

const TEST_FILE = /(^|\/)(test_[^/]+\.py|[^/]+_test\.py|[^/]+\.(test|spec)\.[cm]?[jt]sx?)$/i;
const JS_SOURCE = /\.[cm]?[jt]sx?$/i;

function testCandidates(rel: string): string[] {
	const slash = rel.lastIndexOf("/");
	const dir = slash === -1 ? "" : rel.slice(0, slash + 1);
	const file = rel.slice(slash + 1);
	const dot = file.indexOf(".");
	const stem = dot === -1 ? file : file.slice(0, dot);
	const ext = dot === -1 ? "" : file.slice(dot);
	if (/\.py$/i.test(rel)) return [`${dir}test_${stem}.py`, `${dir}${stem}_test.py`, `tests/test_${stem}.py`, `test/test_${stem}.py`];
	if (!JS_SOURCE.test(rel)) return [];
	return [`${dir}${stem}.test${ext}`, `${dir}${stem}.spec${ext}`, `${dir}__tests__/${stem}.test${ext}`, `test/${stem}.test${ext}`, `tests/${stem}.test${ext}`];
}

export function focusCommand(command: string | undefined, changed: string[], exists: (path: string) => boolean = () => false): { command: string; focus: string[] } | undefined {
	const text = String(command ?? "").trim();
	const paths = [...new Set(changed.map((path) => String(path).replace(/\\/g, "/")))];
	if (!text || !paths.length) return undefined;
	const cargo = /\bcargo\s+(nextest\s+run|test)\b/.exec(text);
	if (cargo) {
		const stems = [...new Set(paths.filter((p) => /\.rs$/i.test(p)).map((p) => (p.split("/").pop() ?? p).replace(/\.rs$/i, "")).filter((stem) => !["mod", "lib", "main", "build"].includes(stem)))];
		if (stems.length !== paths.length || !stems.length) return undefined;
		if (cargo[1] === "test" && stems.length !== 1) return undefined;
		return { command: `${text} ${stems.join(" ")}`, focus: stems };
	}
	const runner = /\b(vitest|jest|pytest)\b/.test(text) ? "append" : /\bnode\s+(?:[^|&;]*\s)?--test\b/.test(text) ? "node" : undefined;
	if (!runner) return undefined;
	const files: string[] = [];
	for (const path of paths) {
		const found = TEST_FILE.test(path) ? [path] : testCandidates(path).filter((candidate) => exists(candidate));
		if (!found.length) return undefined;
		files.push(...found);
	}
	const unique = [...new Set(files)];
	if (runner === "append") return { command: `${text} ${unique.join(" ")}`, focus: unique };
	const base = text.replace(/(--test)(\s+(?!-)[^\s|&;]+)+\s*$/, "$1");
	return { command: `${base} ${unique.join(" ")}`, focus: unique };
}
