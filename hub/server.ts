import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { buildId } from "./build.ts";
import { pickColor } from "./colors.ts";
import { HOST, HUB_DIR, LOG_FILE, PORT, ensureHubDir, loadConfig, mergeDeep, readToken, saveConfig } from "./config.ts";
import { type PrRef, fetchPr, fetchPrForCwd, ghAvailable, isPrRef, prKey, prTransitions } from "./github.ts";
import { discoverPiProcesses } from "./discovery.ts";
import { changeComplexity, cleanMermaid } from "./change-diagram.ts";
import { type LinkResult, type NoteResult, createKnowledge } from "./knowledge.ts";
import { ROOT_ID } from "./knowledge-graph.ts";
import { createNotifier } from "./notify.ts";
import { HIDDEN, Store, newId, publicView } from "./store.ts";
import { createWorktree, focusSession, openBrowser, spawnAgent } from "./terminal.ts";
import { compareRuns, defaultTestCommand, flakyTests, parseTestOutput, stripAnsi } from "./test-parsers.ts";
import { cleanEnv, runInSandbox } from "./sandbox.ts";
import { type DoneGate, approvalStats, bufferDepth, doneGate, earnsTrust, needsYou, repeatedFailure, reviewRisk, sandboxOverlay, trustActive, newestPending, focusCommand } from "./workflow.ts";

import { HUB_VERSION } from "./version.ts";
import type { AgentEvent, ChannelMessage, RequestBody, Role, Route, RouteHandler } from "./server-types.ts";
import type { AutoApproveRule, ChangedFile, Changeset, ChatEntry, CollectionName, Collections, Evidence, Explanation, HubConfig, InboxItem, LineStats, PullRequest, Review, Session, StoreMessage, Task, TestRun, Usage } from "./types.ts";
import type { DiscoveredProcess } from "./discovery.ts";
import type { DiagramFile } from "./change-diagram.ts";

export interface HubOptions {
	port?: number;
	stateFile?: string | null;
	silent?: boolean;
	openBrowserFn?: (url: string) => unknown;
	onShutdown?: () => void;
	humanToken?: string;
	discover?: (connectedPids: Set<number>) => Promise<DiscoveredProcess[]> | DiscoveredProcess[];
	knowledgeDir?: string;
}

interface EvidencePlan {
	command: string;
	cwd?: string;
	sessionId?: string;
}

interface SandboxSlot {
	running: { reviewId: string; sessionId?: string; controller: AbortController } | undefined;
	queue: Map<string, EvidencePlan>;
}

type InboxDraft = Omit<InboxItem, "id" | "createdAt" | "resolved" | "priority"> & Partial<Pick<InboxItem, "priority">>;
export { HUB_VERSION };
const BUILD = buildId();

const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".json": "application/json",
	".woff2": "font/woff2",
};
const OFFLINE_GRACE_MS = 8000;
const BODY_LIMIT = 64 * 1024 * 1024;

export function lineStats(before: string, after: string) {
	const a = String(before ?? "").split("\n");
	const b = String(after ?? "").split("\n");
	if (!before) return { added: after ? b.length - (b.at(-1) === "" ? 1 : 0) : 0, removed: 0 };
	if (!after) return { added: 0, removed: a.length - (a.at(-1) === "" ? 1 : 0) };
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	if (midA.length * midB.length > 2_000_000) return { added: midB.length, removed: midA.length };
	const prev = new Uint32Array(midB.length + 1);
	const cur = new Uint32Array(midB.length + 1);
	for (let i = 1; i <= midA.length; i++) {
		for (let j = 1; j <= midB.length; j++) cur[j] = midA[i - 1] === midB[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
		prev.set(cur);
	}
	const common = prev[midB.length];
	return { added: midB.length - common, removed: midA.length - common };
}

export function globToRegExp(glob: string) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			out += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
			i += glob[i + 2] === "/" ? 2 : 1;
		} else if (c === "*") out += "[^/]*";
		else if (c === "?") out += "[^/]";
		else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "i");
}

export function matchesAutoApprove(rules: AutoApproveRule[] | undefined, { relPath, absPath, sessionName, tool }: { relPath: string; absPath: string; sessionName: string | undefined; tool: string }): AutoApproveRule | undefined {
	for (const rule of rules ?? []) {
		if (!rule?.glob) continue;
		if (rule.tool && rule.tool !== tool) continue;
		if (rule.session && rule.session.toLowerCase() !== String(sessionName ?? "").toLowerCase()) continue;
		const regex = globToRegExp(rule.glob.replace(/\\/g, "/"));
		if (regex.test(relPath) || regex.test(absPath)) return rule;
	}
	return undefined;
}

export function pathKey(path: string) {
	const resolved = toPosix(resolve(String(path ?? "")));
	return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function toPosix(path: string) {
	return String(path ?? "").split(sep).join("/");
}

function excerpt(text: string | undefined, max = 280) {
	const value = String(text ?? "").replace(/\s+/g, " ").trim();
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export const AGENT_ROUTES = new Set([
	"POST /api/sessions/register",
	"GET /api/sessions/:id/channel",
	"POST /api/sessions/:id/events",
	"POST /api/sessions/:id/state",
	"POST /api/sessions/:id/watch-prs",
	"GET /api/agent-config",
	"POST /api/open-dashboard",
	"POST /api/reviews",
	"GET /api/reviews/:id",
	"POST /api/reviews/:id/chat",
	"POST /api/reviews/:id/revision",
	"POST /api/reviews/:id/promote",
	"POST /api/reviews/:id/cancel",
	"POST /api/reviews/:id/applied",
	"POST /api/reviews/:id/diagram",
	"POST /api/changesets",
	"GET /api/changesets/:id",
	"POST /api/changesets/:id/diagram",
	"GET /api/knowledge/context",
	"GET /api/knowledge/brief",
	"POST /api/knowledge/notes",
	"POST /api/knowledge/links",
	"POST /api/questions",
	"GET /api/inbox/:id",
	"POST /api/inbox/:id/resolve",
	"GET /api/agents",
	"POST /api/messages",
	"GET /api/tasks",
	"POST /api/tasks",
	"PATCH /api/tasks/:id",
	"POST /api/knowledge/notes/:id/confirm",
	"GET /api/tasks/:id/knowledge",
	"POST /api/tests/ingest",
	"POST /api/shutdown",
]);

export function createHub({ port = PORT, stateFile, silent = false, openBrowserFn = openBrowser, onShutdown, humanToken: fixedHumanToken, discover = discoverPiProcesses, knowledgeDir }: HubOptions = {}) {
	ensureHubDir();
	const token = readToken();
	const humanToken = fixedHumanToken ?? process.env.PI_HUB_HUMAN_TOKEN ?? randomBytes(24).toString("hex");
	let config = loadConfig();
	const store = new Store(stateFile);
	const channels = new Map<string, Set<ServerResponse>>();
	const browsers = new Set<ServerResponse>();
	const offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const runningTests = new Map<string, ChildProcess>();
	let lastBrowserOpen = 0;
	let actualPort = port;

	const knowledge = createKnowledge({ store, dir: knowledgeDir ?? join(stateFile ? dirname(stateFile) : HUB_DIR, "knowledge"), pathKey, log });

	const baseUrl = () => `http://${HOST}:${actualPort}/?token=${humanToken}`;
	const notify = silent ? () => {} : createNotifier(() => config, baseUrl);

	function log(line: string) {
		try {
			appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
		} catch {}
	}

	for (const session of store.all("sessions")) {
		if (session.online) store.patch("sessions", session.id, { online: false, status: "offline" });
	}
	for (const review of store.all("reviews")) {
		if (["pending", "thinking", "buffered"].includes(review.status)) store.patch("reviews", review.id, { status: "stale" });
	}

	const NOISY = new Set(["lastActivity", "usage", "usageByModel", "lastTool", "turns", "runTurns", "updatedAt"]);
	const heldPatches = new Map<string, Record<string, unknown>>();
	let heldTimer: ReturnType<typeof setTimeout> | null = null;

	function toBrowsers(message: StoreMessage): void {
		if (!browsers.size || (message.coll && HIDDEN.has(message.coll))) return;
		const payload = `data: ${JSON.stringify(message)}\n\n`;
		for (const res of browsers) res.write(payload);
	}

	function releaseHeld(id: string) {
		const held = heldPatches.get(id);
		if (!held) return;
		heldPatches.delete(id);
		toBrowsers({ t: "patch", coll: "sessions", id, fields: held });
	}

	store.subscribe((message) => {
		if (message.coll === "sessions" && message.t === "patch" && !message.unset && Object.keys(message.fields).every((key) => NOISY.has(key))) {
			heldPatches.set(message.id, { ...heldPatches.get(message.id), ...message.fields });
			heldTimer ??= setTimeout(() => {
				heldTimer = null;
				for (const id of [...heldPatches.keys()]) releaseHeld(id);
			}, 1000);
			return;
		}
		if (message.coll === "sessions" && (message.t === "patch" || message.t === "remove")) releaseHeld(message.id);
		if (message.coll === "sessions" && message.t === "upsert") releaseHeld(message.item.id);
		toBrowsers(message);
	});

	function sendToSession(sessionId: string, message: ChannelMessage): boolean {
		const set = channels.get(sessionId);
		if (!set?.size) return false;
		const payload = `data: ${JSON.stringify(message)}\n\n`;
		for (const res of set) res.write(payload);
		return true;
	}

	function workspaceKey(session: Session | undefined) {
		return pathKey(session?.repoRoot || session?.cwd || session?.id || "");
	}

	function workspaceOrdinal(session: Session | undefined) {
		if (!session?.online) return undefined;
		const key = workspaceKey(session);
		const siblings = store
			.all("sessions")
			.filter((s) => s.online && workspaceKey(s) === key)
			.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
		if (siblings.length < 2) return undefined;
		return { ordinal: siblings.findIndex((s) => s.id === session.id) + 1, of: siblings.length };
	}

	function announceWorkspaceSlots(key: string) {
		for (const session of store.all("sessions")) {
			if (session.online && workspaceKey(session) === key) sendToSession(session.id, { type: "workspace_slot", slot: workspaceOrdinal(session) ?? null });
		}
	}

	function sessionLabel(session: Session | undefined) {
		const base = session?.name || session?.repo || session?.cwd?.split(/[\\/]/).pop() || session?.id;
		const slot = session ? workspaceOrdinal(session) : undefined;
		return slot ? `${base} #${slot.ordinal}` : base;
	}

	function addInbox(item: InboxDraft): InboxItem {
		const urgent = needsYou(item.kind);
		const entry = store.upsert("inbox", { id: newId("in"), createdAt: Date.now(), resolved: false, priority: urgent ? "now" : "fyi", ...item });
		const session = store.get("sessions", item.sessionId);
		if (!urgent && config.notifications?.digest) return entry;
		notify({
			kind: item.kind,
			title: `${session ? `[${sessionLabel(session)}] ` : ""}${item.title}`,
			body: item.body ?? "",
			path: item.path,
		});
		return entry;
	}

	function resolveInbox(predicate: (item: InboxItem) => boolean, fields: Partial<InboxItem> = {}): void {
		for (const item of store.all("inbox")) {
			if (!item.resolved && predicate(item)) store.patch("inbox", item.id, { resolved: true, resolvedAt: Date.now(), ...fields });
		}
	}

	function maybeOpenBrowser(path: string) {
		if (!config.openBrowserOnReview || browsers.size > 0 || silent) return;
		if (Date.now() - lastBrowserOpen < 60000) return;
		lastBrowserOpen = Date.now();
		openBrowserFn(`${baseUrl()}${path ?? ""}`);
	}

	function findSession(target: string) {
		const needle = String(target ?? "").toLowerCase().trim();
		const sessions = store.all("sessions");
		return (
			sessions.find((s) => s.id.toLowerCase() === needle) ??
			sessions.find((s) => s.online && String(s.name ?? "").toLowerCase() === needle) ??
			sessions.find((s) => s.online && s.color?.name === needle) ??
			sessions.find((s) => s.online && String(sessionLabel(s)).toLowerCase() === needle) ??
			sessions.find((s) => String(s.name ?? "").toLowerCase() === needle) ??
			sessions.find((s) => s.online && String(s.repo ?? "").toLowerCase() === needle)
		);
	}

	const REGISTER_FIELDS = ["id", "name", "cwd", "repo", "repoRoot", "isGitRepo", "branch", "pid", "host", "platform", "tmuxPane", "tmuxSocket", "termProgram", "model", "sessionFile", "piSessionId", "reviewMode", "models"];
	const STATE_FIELDS = ["context", "model", "models", "branch", "reviewMode", "name"];

	function taskOf(sessionId: string) {
		const id = knowledge.activeTaskOf(store.get("sessions", sessionId));
		return id ? store.get("tasks", id) : undefined;
	}

	function taskTag(sessionId: string) {
		const task = taskOf(sessionId);
		return task ? { taskId: task.id } : {};
	}

	function wantedModel(session: Session | undefined): string {
		if (session?.modelChoice === "@own") return "";
		return (session ? taskOf(session.id)?.model : undefined) || session?.modelChoice || config.models?.default || "";
	}

	function sendLookahead(sessionId: string, force = false): void {
		const session = store.get("sessions", sessionId);
		if (!session) return;
		const depth = bufferDepth(approvalStats(store.all("reviews"), sessionId), config.review?.lookahead !== false, config.review?.adaptiveBuffer !== false);
		if (!force && session.bufferDepth === depth) return;
		store.patch("sessions", sessionId, { bufferDepth: depth });
		sendToSession(sessionId, { type: "lookahead", depth });
	}

	function updateRisk(reviewId: string) {
		const review = store.get("reviews", reviewId);
		if (review) store.patch("reviews", reviewId, { risk: reviewRisk(review) });
	}

	function lockFor(sessionId: string, absPath: string) {
		return store.all("reviews").find((r) => r.sessionId !== sessionId && ["pending", "thinking"].includes(r.status) && pathKey(r.absPath) === pathKey(absPath))?.id;
	}

	function releaseLocks(reviewId: string) {
		for (const review of store.all("reviews")) {
			if (review.lockedBy !== reviewId) continue;
			store.patch("reviews", review.id, { lockedBy: undefined });
			updateRisk(review.id);
			store.appendEvent(review.sessionId, { kind: "review", text: `${review.path} is unlocked: the other agent's change to it was decided`, reviewId: review.id });
		}
	}

	const sandboxes = new Map<string, SandboxSlot>();
	const LIVE: string[] = ["pending", "thinking", "buffered"];
	const isTesting = (status: string | undefined): boolean => status === "queued" || status === "running";
	let sandboxesRunning = 0;

	function evidencePlan(session: Session | undefined) {
		const last = session?.lastTest?.id ? store.get("testRuns", session.lastTest.id) : undefined;
		if (last?.command && last.source !== "sandbox") return { command: last.command, cwd: last.cwd };
		const root = session?.repoRoot || session?.cwd;
		if (!root || !existsSync(root)) return undefined;
		const command = defaultTestCommand(readdirSync(root));
		return command ? { command, cwd: root } : undefined;
	}

	function sandboxSlot(repoRoot: string) {
		const slot = sandboxes.get(repoRoot) ?? { running: undefined, queue: new Map() };
		sandboxes.set(repoRoot, slot);
		return slot;
	}

	function coverBy(older: Review, newest: Review) {
		if (older.id === newest.id || !LIVE.includes(older.status)) return;
		store.patch("reviews", older.id, { evidence: { status: "covered", coveredBy: newest.id, command: newest.evidence?.command, revision: older.revisions.length } });
	}

	function scheduleEvidence(reviewId: string) {
		if (config.review?.testEvidence === false) return;
		const review = store.get("reviews", reviewId);
		if (!review || review.snippetOnly || !LIVE.includes(review.status)) return;
		const session = store.get("sessions", review.sessionId);
		const repoRoot = session?.repoRoot;
		if (!session?.isGitRepo || !repoRoot || !existsSync(repoRoot)) return;
		const plan = evidencePlan(session);
		if (!plan) {
			store.patch("reviews", reviewId, { evidence: { status: "skipped", reason: "no test command is known for this repository yet" } });
			return;
		}
		const target = newestPending(store.all("reviews"), review.sessionId) ?? review;
		const slot = sandboxSlot(repoRoot);
		for (const [queuedId, queued] of slot.queue) {
			if (queued.sessionId !== review.sessionId) continue;
			slot.queue.delete(queuedId);
		}
		if (slot.running?.sessionId === review.sessionId) slot.running.controller.abort();
		store.patch("reviews", target.id, { evidence: { status: "queued", command: plan.command, revision: target.revisions.length } });
		const queuedTarget = store.get("reviews", target.id) ?? target;
		for (const older of store.all("reviews")) if (older.sessionId === review.sessionId && older.createdAt <= target.createdAt) coverBy(older, queuedTarget);
		slot.queue.set(target.id, { ...plan, sessionId: review.sessionId });
		drainSandboxes();
	}

	function settleEvidence(reviewId: string) {
		const review = store.get("reviews", reviewId);
		if (!review) return;
		for (const slot of sandboxes.values()) {
			slot.queue.delete(reviewId);
			if (slot.running?.reviewId === reviewId) slot.running.controller.abort();
		}
		const remaining = store.all("reviews").filter((item) => item.id !== reviewId && item.sessionId === review.sessionId && LIVE.includes(item.status));
		const waiting = remaining.some((item) => item.evidence?.status === "covered");
		const active = remaining.some((item) => isTesting(item.evidence?.status));
		const first = remaining[0];
		if (waiting && !active && first) scheduleEvidence(first.id);
	}

	function drainSandboxes() {
		const limit = Math.max(1, Number(config.review?.testConcurrency) || 1);
		for (const [repoRoot, slot] of sandboxes) {
			if (closing || sandboxesRunning >= limit) return;
			if (slot.running || !slot.queue.size) continue;
			const next = slot.queue.entries().next().value;
			if (!next) continue;
			const [reviewId, plan] = next;
			slot.queue.delete(reviewId);
			const controller = new AbortController();
			slot.running = { reviewId, sessionId: plan.sessionId, controller };
			sandboxesRunning++;
			produceEvidence(reviewId, repoRoot, plan, controller.signal)
				.catch((error) => {
					log(`evidence ${reviewId}: ${error.message}`);
					if (store.get("reviews", reviewId)) store.patch("reviews", reviewId, { evidence: { status: "error", error: error.message } });
				})
				.finally(() => {
					slot.running = undefined;
					sandboxesRunning--;
					drainSandboxes();
				});
		}
	}

	function focusedPlan(review: Review, plan: EvidencePlan, repoRoot: string): { command: string; focus: string[] } | undefined {
		if (!config.review?.focusedTests) return undefined;
		const changed = sandboxOverlay(store.all("reviews"), review).map((file) => relative(repoRoot, file.absPath).replace(/\\/g, "/")).filter((rel) => rel && !rel.startsWith(".."));
		return focusCommand(plan.command, changed, (rel) => existsSync(join(repoRoot, rel)));
	}

	function spreadEvidence(newest: Review, evidence: Evidence): void {
		for (const older of store.all("reviews")) {
			if (older.id === newest.id || older.evidence?.status !== "covered" || older.evidence.coveredBy !== newest.id || !LIVE.includes(older.status)) continue;
			const next: Evidence = evidence.status === "passed" ? { ...evidence, coveredBy: newest.id, revision: older.revisions.length } : { status: "skipped", reason: "it was tested together with a newer change from this agent, and that run failed", coveredBy: newest.id, testRunId: evidence.testRunId };
			store.patch("reviews", older.id, { evidence: next });
			updateRisk(older.id);
			maybeEarnTrust(older.id);
		}
	}

	async function produceEvidence(reviewId: string, repoRoot: string, plan: EvidencePlan, signal: AbortSignal): Promise<void> {
		const review = store.get("reviews", reviewId);
		if (!review || !LIVE.includes(review.status)) return;
		const revision = review.revisions.length;
		const startedAt = Date.now();
		const focused = focusedPlan(review, plan, repoRoot);
		const command = focused?.command ?? plan.command;
		store.patch("reviews", reviewId, { evidence: { status: "running", command, revision, at: startedAt, ...(focused ? { scope: "focused" as const, focus: focused.focus } : {}) } });
		const result = await runInSandbox({ repoRoot, cwd: plan.cwd, files: sandboxOverlay(store.all("reviews"), review), command, signal, timeoutMs: Math.max(10, Number(config.review?.testTimeoutSeconds) || 300) * 1000 });
		const fresh = store.get("reviews", reviewId);
		if (closing || !fresh) return;
		if (result.error !== undefined) {
			store.patch("reviews", reviewId, { evidence: { status: "error", command, error: result.error, revision } });
			return;
		}
		if (result.cancelled) return;
		const id = newId("tr");
		store.upsert("testRuns", { id, sessionId: review.sessionId, cwd: plan.cwd, command, source: "sandbox", status: "running", startedAt, createdAt: startedAt, reviewId, ...(review.taskId ? { taskId: review.taskId } : {}) });
		const run = finishTestRun(id, { command, output: result.output, exitCode: result.exitCode, sessionId: review.sessionId, cwd: plan.cwd, startedAt, source: "sandbox" });
		if (fresh.revisions.length !== revision) return;
		const evidence: Evidence = { status: run.status === "passed" ? "passed" : "failed", command, summary: run.summary, newFailures: run.newFailures, testRunId: id, revision, timedOut: result.timedOut, at: Date.now(), ...(focused ? { scope: "focused" as const, focus: focused.focus } : {}) };
		store.patch("reviews", reviewId, { evidence });
		updateRisk(reviewId);
		maybeEarnTrust(reviewId);
		spreadEvidence(fresh, evidence);
	}

	function maybeEarnTrust(reviewId: string) {
		const review = store.get("reviews", reviewId);
		if (!review || review.status !== "pending" || review.lockedBy) return;
		const rules = config.review?.earnedTrust;
		if (!rules?.enabled) return;
		if (!earnsTrust(review, approvalStats(store.all("reviews"), review.sessionId), rules)) return;
		decideReview(reviewId, { decision: "approve" });
		store.patch("reviews", reviewId, { auto: "earned trust: small, low risk, tests pass" });
	}

	function finishTask(task: Task) {
		for (const dependent of store.all("tasks").filter((t) => (t.deps ?? []).includes(task.id))) {
			if (dependent.owner) sendToSession(dependent.owner, { type: "task_unblocked", task: dependent, unblockedBy: task });
		}
		if (task.worktree?.path) addInbox({ kind: "cleanup", title: `Worktree for "${excerpt(task.title, 60)}" can be removed`, body: task.worktree.path, refId: task.id, path: "#/tasks" });
	}

	function applyModel(sessionId: string) {
		const session = store.get("sessions", sessionId);
		const model = wantedModel(session);
		if (session && model && model !== session.model) sendToSession(sessionId, { type: "model", model });
	}

	function pick<T extends object>(source: object | undefined, keys: readonly string[]): Partial<T> {
		const bag = (source ?? {}) as Record<string, unknown>;
		return Object.fromEntries(keys.filter((key) => bag[key] !== undefined).map((key) => [key, bag[key]])) as Partial<T>;
	}

	const pendingSpawns: { cwd: string; trust: "auto" | "review"; mode: "gate" | "checkpoint"; taskId?: string; expires: number }[] = [];
	const changeMarks = new Map<string, number>();

	function claimSpawn(cwd: string) {
		const now = Date.now();
		for (let i = pendingSpawns.length - 1; i >= 0; i--) if ((pendingSpawns[i]?.expires ?? 0) < now) pendingSpawns.splice(i, 1);
		const index = pendingSpawns.findIndex((spawn) => spawn.cwd === pathKey(cwd ?? ""));
		return index === -1 ? undefined : pendingSpawns.splice(index, 1)[0];
	}

	function registerSession(rawBody: RequestBody): Session {
		const body = pick<Session>(rawBody, REGISTER_FIELDS);
		const id = String(body.id ?? "");
		const spawned = store.get("sessions", id) ? undefined : claimSpawn(body.cwd ?? "");
		if (spawned) {
			body.reviewMode = spawned.mode;
			setTimeout(() => {
				store.patch("sessions", id, { trust: spawned.trust, reviewMode: spawned.mode });
				sendToSession(id, { type: "trust", mode: spawned.trust });
				sendToSession(id, { type: "mode", mode: spawned.mode });
				if (spawned.taskId && store.get("tasks", spawned.taskId)) store.patch("tasks", spawned.taskId, { owner: id, status: "doing" });
			}, 1500);
		}
		const sessions = store.all("sessions");
		const previous = store.get("sessions", id);
		const color = pickColor(sessions, id);
		const session = store.upsert("sessions", {
			createdAt: previous?.createdAt ?? Date.now(),
			status: previous?.status && previous.status !== "offline" ? previous.status : "idle",
			trust: previous?.trust ?? "review",
			usage: previous?.usage ?? { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			turns: previous?.turns ?? 0,
			filesTouched: previous?.filesTouched ?? [],
			...body,
			id,
			color,
			online: true,
			lastSeen: Date.now(),
		});
		log(`register ${session.id} ${session.cwd}`);
		if (session.isGitRepo && session.repoRoot && existsSync(session.repoRoot)) void knowledge.addRepo(session.repoRoot, "session").catch((error: unknown) => log(`knowledge add failed: ${error instanceof Error ? error.message : String(error)}`));
		return session;
	}

	function markOnline(sessionId: string, online: boolean): void {
		clearTimeout(offlineTimers.get(sessionId));
		if (online) {
			store.patch("sessions", sessionId, { online: true, lastSeen: Date.now(), status: store.get("sessions", sessionId)?.status === "offline" ? "idle" : store.get("sessions", sessionId)?.status });
			return;
		}
		offlineTimers.set(
			sessionId,
			setTimeout(() => {
				if (channels.get(sessionId)?.size) return;
				const gone = store.patch("sessions", sessionId, { online: false, status: "offline", lastSeen: Date.now() });
				if (gone) announceWorkspaceSlots(workspaceKey(gone));
				for (const review of store.all("reviews")) {
					if (review.sessionId === sessionId && ["pending", "thinking", "buffered"].includes(review.status)) store.patch("reviews", review.id, { status: "stale" });
				}
				resolveInbox((item) => item.sessionId === sessionId && ["review", "question"].includes(item.kind), { outcome: "session offline" });
			}, OFFLINE_GRACE_MS),
		);
	}

	function touchFile(sessionId: string, absPath: string) {
		const session = store.get("sessions", sessionId);
		if (!session) return;
		const files = new Set(session.filesTouched ?? []);
		if ([...files].some((f) => pathKey(f) === pathKey(absPath))) return;
		files.add(absPath);
		store.patch("sessions", sessionId, { filesTouched: [...files].slice(-500) });
	}

	function findConflicts(sessionId: string, absPath: string) {
		const cutoff = Date.now() - 12 * 3600 * 1000;
		const key = pathKey(absPath);
		return store
			.all("sessions")
			.filter((s) => s.id !== sessionId && (s.online || (s.lastSeen ?? 0) > cutoff))
			.filter((s) => (s.filesTouched ?? []).some((f) => pathKey(f) === key) || store.all("reviews").some((r) => r.sessionId === s.id && pathKey(r.absPath) === key && r.status === "pending"))
			.map((s) => ({ sessionId: s.id, name: sessionLabel(s), color: s.color }));
	}

	function handleEvent(sessionId: string, event: AgentEvent): void {
		const session = store.get("sessions", sessionId);
		if (!session) return;
		const now = Date.now();
		switch (event.kind) {
			case "agent_start":
				store.patch("sessions", sessionId, { status: "working", currentPrompt: excerpt(event.prompt, 400), runStartedAt: now, runTurns: 0, runStartCost: session.usage?.cost ?? 0, lastActivity: now, recentErrors: [], flags: {} });
				store.appendEvent(sessionId, { kind: "agent_start", text: excerpt(event.prompt, 600) });
				break;
			case "turn_end":
				store.patch("sessions", sessionId, { turns: (session.turns ?? 0) + 1, runTurns: (session.runTurns ?? 0) + 1, lastActivity: now });
				break;
			case "tool_start":
				if (["edit", "write", "bash"].includes(event.toolName ?? "")) changeMarks.set(pathKey(session.cwd ?? ""), now);
				store.patch("sessions", sessionId, { lastTool: { name: event.toolName ?? "tool", summary: excerpt(event.summary, 160), at: now }, lastActivity: now });
				store.appendEvent(sessionId, { kind: "tool", toolName: event.toolName, text: excerpt(event.summary, 300), toolCallId: event.toolCallId });
				break;
			case "tool_end":
				if (event.isError) {
					store.appendEvent(sessionId, { kind: "tool_error", toolName: event.toolName, text: excerpt(event.summary, 400) });
					const recentErrors = [...(session.recentErrors ?? []), { toolName: event.toolName, text: excerpt(event.summary, 200) }].slice(-5);
					store.patch("sessions", sessionId, { recentErrors });
					const repeated = repeatedFailure(recentErrors);
					if (repeated && !session.flags?.stuck) {
						store.patch("sessions", sessionId, { flags: { ...(session.flags ?? {}), stuck: now } });
						addInbox({ kind: "stuck", sessionId, title: "Agent looks stuck", body: `${repeated.toolName} failed the same way 3 times: ${excerpt(repeated.text, 160)}`, path: `#/agents/${sessionId}` });
					}
				} else if (session.recentErrors?.length) store.patch("sessions", sessionId, { recentErrors: [] });
				break;
			case "assistant":
				store.patch("sessions", sessionId, { lastMessage: excerpt(event.text, 500), lastActivity: now });
				store.appendEvent(sessionId, { kind: "assistant", text: excerpt(event.text, 1200) });
				break;
			case "usage": {
				const previous = session.usage;
				const usage: Usage = {
					...previous,
					cost: (previous?.cost ?? 0) + (event.cost ?? 0),
					input: (previous?.input ?? 0) + (event.input ?? 0),
					output: (previous?.output ?? 0) + (event.output ?? 0),
					cacheRead: (previous?.cacheRead ?? 0) + (event.cacheRead ?? 0),
					cacheWrite: (previous?.cacheWrite ?? 0) + (event.cacheWrite ?? 0),
				};
				const model = event.model || session.model || "unknown";
				const byModel: Record<string, Usage> = { ...(session.usageByModel ?? {}) };
				const known = byModel[model];
				const entry: Usage = { ...known, cost: (known?.cost ?? 0) + (event.cost ?? 0), input: (known?.input ?? 0) + (event.input ?? 0), output: (known?.output ?? 0) + (event.output ?? 0) };
				byModel[model] = entry;
				store.patch("sessions", sessionId, { usage, usageByModel: byModel });
				const limit = Number(config.budget?.perRun) || 0;
				const runCost = usage.cost - (session.runStartCost ?? 0);
				if (limit > 0 && runCost > limit && !session.flags?.budget) {
					store.patch("sessions", sessionId, { flags: { ...(session.flags ?? {}), budget: now } });
					const stop = Boolean(config.budget?.stop);
					addInbox({ kind: "budget", sessionId, title: `Run passed $${limit.toFixed(2)}`, body: `This run has cost $${runCost.toFixed(2)}${stop ? ", so it was stopped" : ""}.`, path: `#/agents/${sessionId}` });
					if (stop) sendToSession(sessionId, { type: "abort" });
				}
				break;
			}
			case "agent_end": {
				const duration = session.runStartedAt ? now - session.runStartedAt : undefined;
				store.patch("sessions", sessionId, { status: event.error ? "error" : "idle", lastActivity: now, lastError: event.error });
				knowledge.touchPath(session.repoRoot || session.cwd);
				store.appendEvent(sessionId, { kind: "agent_end", text: excerpt(event.text, 600), error: event.error });
				if (event.text || event.error) {
					store.upsert("results", {
						id: newId("res"),
						sessionId,
						...taskTag(sessionId),
						createdAt: now,
						prompt: session.currentPrompt,
						text: event.text ?? "",
						error: event.error,
						durationMs: duration,
						turns: session.runTurns,
						cost: Math.max(0, (session.usage?.cost ?? 0) - (session.runStartCost ?? 0)),
						files: event.files ?? [],
					});
				}
				if (event.error) addInbox({ kind: "error", sessionId, title: "Agent errored", body: excerpt(event.error, 200), path: `#/agents/${sessionId}` });
				else addInbox({ kind: "done", sessionId, title: "Agent finished", body: excerpt(event.text, 200), path: `#/agents/${sessionId}` });
				break;
			}
			case "progress":
				store.patch("sessions", sessionId, { progress: { steps: event.steps ?? [], note: event.note, at: now } });
				store.appendEvent(sessionId, { kind: "progress", text: excerpt(event.note ?? `${(event.steps ?? []).filter((s) => s.status === "done").length}/${(event.steps ?? []).length} steps`, 300) });
				break;
			case "summary": {
				store.patch("sessions", sessionId, { summary: { text: event.text ?? "", at: now } });
				const task = taskOf(sessionId);
				if (task && event.text) store.patch("tasks", task.id, { notes: [...(task.notes ?? []), { text: `Run summary:\n${excerpt(event.text, 1500)}`, by: sessionId, at: now }] });
				store.appendEvent(sessionId, { kind: "summary", text: excerpt(event.text, 800) });
				break;
			}
			case "error":
				store.appendEvent(sessionId, { kind: "error", text: excerpt(event.text, 600) });
				break;
			default:
				store.appendEvent(sessionId, { kind: event.kind ?? "event", text: excerpt(event.text ?? JSON.stringify(event), 400) });
		}
	}

	function createReview(body: RequestBody): Review | undefined {
		const sessionId = body.sessionId ?? "";
		const tool = body.tool ?? "edit";
		const session = store.get("sessions", sessionId);
		const rawAbsPath = String(body.absPath ?? "");
		const absPath = isAbsolute(rawAbsPath) || /^[\/]/.test(rawAbsPath) ? rawAbsPath : resolve(rawAbsPath);
		const relPath = toPosix(session?.cwd ? relative(session.cwd, absPath) : (body.path ?? absPath));
		const id = newId("rv");
		const conflicts = findConflicts(sessionId, absPath);
		const rule = matchesAutoApprove(config.review.autoApprove, { relPath, absPath: toPosix(absPath), sessionName: session?.name, tool });
		const auto = trustActive(session) ? "session trust" : rule ? `rule ${rule.glob}` : undefined;
		const lockedBy = auto || body.held ? undefined : lockFor(sessionId, absPath);
		if (!body.snippetOnly && ![...store.sessionBaselines(sessionId).keys()].some((p) => pathKey(p) === pathKey(absPath))) store.recordBaseline(sessionId, absPath, body.oldContent ?? "");
		touchFile(sessionId, absPath);
		const review = store.upsert("reviews", {
			id,
			sessionId: sessionId,
			toolCallId: body.toolCallId,
			tool,
			path: relPath,
			absPath,
			isNew: Boolean(body.isNew),
			snippetOnly: Boolean(body.snippetOnly),
			oldContent: body.oldContent ?? "",
			stats: lineStats(body.oldContent ?? "", body.newContent ?? ""),
			intent: excerpt(body.intent ?? session?.lastMessage ?? "", 600),
			step: (session?.progress?.steps ?? []).find((step) => step.status === "active")?.title,
			revisions: [{ n: 1, content: body.newContent ?? "", note: "proposed by agent", by: "agent", at: Date.now() }],
			chat: [],
			conflicts,
			reason: body.reason,
			status: auto ? "approved" : body.held ? "buffered" : "pending",
			auto,
			lockedBy,
			...taskTag(sessionId),
			createdAt: Date.now(),
			decidedAt: auto ? Date.now() : undefined,
		});
		updateRisk(id);
		store.appendEvent(sessionId, { kind: "review", text: `${auto ? `auto-approved (${auto})` : "review requested"}: ${relPath}`, reviewId: id });
		if (conflicts.length && !body.held) {
			addInbox({ kind: "conflict", sessionId: sessionId, refId: id, title: `Conflict on ${relPath}`, body: `Also touched by ${conflicts.map((c) => c.name).join(", ")}`, path: `#/review/${id}` });
		}
		if (!auto) {
			if (!body.held) announceReview(review);
			requestExplain("reviews", id);
			scheduleEvidence(id);
		}
		return store.get("reviews", id);
	}

	function announceReview(review: Review) {
		addInbox({ kind: "review", sessionId: review.sessionId, refId: review.id, title: `Review ${review.tool}: ${review.path}`, body: review.reason ?? "", path: `#/review/${review.id}` });
		store.patch("sessions", review.sessionId, { status: "waiting" });
		maybeOpenBrowser(`#/review/${review.id}`);
	}

	function explainSource(item: Review | Changeset): { files: DiagramFile[]; anchor: string | undefined; revision?: number } {
		if ("revisions" in item) {
			const latest = item.revisions.at(-1);
			return { files: [{ path: item.path, before: item.oldContent ?? "", after: latest?.content ?? "" }], anchor: item.absPath, revision: latest?.n };
		}
		return { files: item.files.map((f) => ({ path: f.path, before: f.before ?? "", after: f.after ?? "", binary: f.binary, tooLarge: f.tooLarge })), anchor: item.root };
	}

	function requestExplain(collection: "reviews" | "changesets", id: string, { force = false }: { force?: boolean } = {}): Explanation | undefined {
		const item = collection === "reviews" ? store.get("reviews", id) : store.get("changesets", id);
		if (!item) return undefined;
		const { files, anchor, revision } = explainSource(item);
		const { complex, reasons } = changeComplexity(files);
		if (!force && (config.review?.explainDiagrams === false || !complex)) return undefined;
		const drawn = knowledge.diagramFor(files, anchor);
		const sent = sendToSession(item.sessionId, { type: collection === "reviews" ? "review_explain" : "changeset_explain", id, reasons });
		const explain: Explanation = {
			status: sent ? "drawing" : drawn ? "ready" : "failed",
			source: "code",
			title: drawn?.title,
			summary: drawn?.summary,
			mermaid: drawn?.mermaid,
			fallback: drawn?.mermaid,
			revision,
			reasons,
			error: sent || drawn ? undefined : "The agent is offline and the code alone was not enough to draw this change.",
			at: Date.now(),
		};
		if (collection === "reviews") store.patch("reviews", id, { explain });
		else store.patch("changesets", id, { explain });
		return explain;
	}

	function saveDiagram(collection: "reviews" | "changesets", id: string, body: RequestBody): unknown {
		const item = collection === "reviews" ? store.get("reviews", id) : store.get("changesets", id);
		if (!item) return [404, { error: "not found" }];
		const current: Explanation = item.explain ?? { status: "pending" };
		const save = (explain: Explanation): void => {
			if (collection === "reviews") store.patch("reviews", id, { explain });
			else store.patch("changesets", id, { explain });
		};
		const mermaid = body.error ? undefined : cleanMermaid(body.mermaid);
		if (!mermaid) {
			const error = String(body.error ?? "The agent's diagram was not valid Mermaid.").slice(0, 300);
			save({ ...current, status: current.mermaid ? "ready" : "failed", error });
			return body.error ? { ok: false } : [400, { error }];
		}
		save({ ...current, status: "ready", source: "agent", title: excerpt(body.title, 120) || current.title, summary: excerpt(body.summary, 500) || current.summary, mermaid, error: undefined, at: Date.now() });
		return { ok: true };
	}

	function decideReview(id: string, body: RequestBody): { status: number; body: unknown } {
		const review = store.get("reviews", id);
		if (!review) return { status: 404, body: { error: "review not found" } };
		if (!["pending", "thinking"].includes(review.status)) return { status: 409, body: { error: `review is ${review.status}` } };
		const decision = body.decision === "approve" ? "approved" : "denied";
		const lock = review.lockedBy ? store.get("reviews", review.lockedBy) : undefined;
		if (decision === "approved" && lock && ["pending", "thinking"].includes(lock.status)) return { status: 409, body: { error: `${sessionLabel(store.get("sessions", lock.sessionId))} has a change to this file waiting for review. Decide that one first.` } };
		const latest = review.revisions.at(-1)?.content ?? "";
		const content = typeof body.content === "string" ? body.content : latest;
		const updated = store.patch("reviews", id, {
			status: decision as Review["status"],
			decidedAt: Date.now(),
			comment: body.comment,
			lineComments: body.lineComments ?? [],
			finalContent: decision === "approved" ? content : undefined,
			partial: decision === "approved" && content !== latest,
		});
		resolveInbox((item) => item.refId === id && item.kind === "review", { outcome: decision });
		settleEvidence(id);
		const delivered = sendToSession(review.sessionId, {
			type: "review_decision",
			reviewId: id,
			decision,
			comment: body.comment,
			lineComments: body.lineComments ?? [],
			content: decision === "approved" ? content : undefined,
		});
		store.appendEvent(review.sessionId, { kind: "review", text: `${decision}: ${review.path}${body.comment ? ` — ${excerpt(body.comment, 200)}` : ""}`, reviewId: id });
		refreshWaiting(review.sessionId);
		releaseLocks(id);
		sendLookahead(review.sessionId);
		if (decision === "approved" && review.explain?.status === "ready" && review.explain.mermaid) {
			const session = store.get("sessions", review.sessionId);
			knowledge.addNote({ target: knowledge.nodeForPath(review.absPath) ?? "", text: `**${review.explain.title || `How ${review.path} changed`}**${review.explain.summary ? `\n\n${review.explain.summary}` : ""}`, role: "agent", session, name: session ? sessionLabel(session) : undefined, taskId: review.taskId, extra: { diagram: review.explain.mermaid, reviewId: id } });
		}
		return { status: 200, body: { review: updated ? publicView("reviews", updated) : undefined, delivered } };
	}

	function refreshWaiting(sessionId: string) {
		const session = store.get("sessions", sessionId);
		if (!session || session.status !== "waiting") return;
		const pending = store.all("reviews").some((r) => r.sessionId === sessionId && ["pending", "thinking"].includes(r.status));
		const asking = store.all("inbox").some((i) => i.sessionId === sessionId && i.kind === "question" && !i.resolved);
		if (!pending && !asking) store.patch("sessions", sessionId, { status: "working" });
	}

	function runTests({ sessionId, cwd, command, source = "hub", extra = {} }: { sessionId?: string; cwd?: string; command?: string; source?: string; extra?: Partial<TestRun> }): { status: 200; body: { id: string; command: string } } | { status: 400; body: { error: string } } {
		const session = sessionId ? store.get("sessions", sessionId) : undefined;
		const workdir = cwd || session?.cwd;
		if (!workdir || !existsSync(workdir)) return { status: 400, body: { error: "no working directory" } };
		const cmd = command || defaultTestCommand(readdirSync(workdir));
		if (!cmd) return { status: 400, body: { error: "no test command detected" } };
		const id = newId("tr");
		const startedAt = Date.now();
		store.upsert("testRuns", { id, sessionId, cwd: workdir, command: cmd, source, status: "running", startedAt, createdAt: startedAt, outputTail: "", ...(sessionId ? taskTag(sessionId) : {}), ...extra });
		const child = spawn(cmd, { cwd: workdir, shell: true, windowsHide: true, env: cleanEnv() });
		runningTests.set(id, child);
		let output = "";
		let flushTimer: ReturnType<typeof setTimeout> | null = null;
		const onData = (chunk: Buffer | string): void => {
			output += chunk.toString();
			if (output.length > 4_000_000) output = output.slice(-2_000_000);
			if (!flushTimer) {
				flushTimer = setTimeout(() => {
					flushTimer = null;
					store.patch("testRuns", id, { outputTail: stripAnsi(output.slice(-6000)) });
				}, 400);
			}
		};
		child.stdout.on("data", onData);
		child.stderr.on("data", onData);
		child.on("error", (error) => onData(Buffer.from(`\n${error.message}\n`)));
		child.on("close", (code) => {
			if (flushTimer) clearTimeout(flushTimer);
			runningTests.delete(id);
			finishTestRun(id, { command: cmd, output, exitCode: code, sessionId, cwd: workdir, startedAt });
		});
		return { status: 200, body: { id, command: cmd } };
	}

	interface FinishedRun {
		command: string;
		output: string;
		exitCode: number | null | undefined;
		sessionId?: string;
		cwd?: string;
		startedAt?: number;
		source?: string;
	}

	function finishTestRun(id: string, { command, output, exitCode, sessionId, cwd, startedAt, source }: FinishedRun): TestRun {
		const parsed = parseTestOutput(command, output, exitCode);
		const sandboxed = source === "sandbox";
		const previousRun = store.get("testRuns", id);
		const history = store
			.all("testRuns")
			.filter((r) => r.id !== id && r.cwd === cwd && r.command === command && r.status !== "running" && r.source !== "sandbox")
			.sort((a, b) => b.createdAt - a.createdAt);
		const last = history[0];
		const comparison = compareRuns(last ? { tests: last.tests ?? [] } : undefined, parsed);
		const changeMark = changeMarks.get(pathKey(cwd ?? "")) ?? 0;
		const flaky = flakyTests([...history.slice(0, 9).reverse(), { ...parsed, changeMark }]);
		const run = store.upsert("testRuns", {
			...(previousRun ?? {}),
			...(!previousRun && sessionId ? taskTag(sessionId) : {}),
			id,
			sessionId,
			cwd,
			command,
			source: source ?? store.get("testRuns", id)?.source ?? "agent",
			createdAt: store.get("testRuns", id)?.createdAt ?? Date.now(),
			startedAt,
			durationMs: startedAt ? Date.now() - startedAt : undefined,
			exitCode,
			framework: parsed.framework,
			status: parsed.status,
			summary: parsed.summary,
			tests: parsed.tests.map((t) => ({ ...t, output: t.output ? String(t.output).slice(0, 8000) : undefined })),
			outputTail: stripAnsi(output.slice(-12000)),
			changeMark,
			newFailures: comparison.newFailures,
			fixed: comparison.fixed,
			flaky: sandboxed ? [] : flaky,
		});
		if (sandboxed) return run;
		if (sessionId) {
			store.appendEvent(sessionId, { kind: "test", text: `${command}: ${parsed.status} (${parsed.summary.passed}✓ ${parsed.summary.failed}✗)`, testRunId: id });
			store.patch("sessions", sessionId, { lastTest: { id, status: parsed.status, summary: parsed.summary, at: Date.now() } });
		}
		if (parsed.status !== "passed") {
			addInbox({
				kind: "test_fail",
				sessionId,
				refId: id,
				title: `Tests ${parsed.status}: ${excerpt(command, 60)}`,
				body: comparison.newFailures.length ? `New failures: ${comparison.newFailures.slice(0, 5).join(", ")}` : `${parsed.summary.failed} failing`,
				path: `#/tests/${id}`,
			});
		}
		return run;
	}

	const prState = new Map();

	function recordPr(pr: PullRequest, session: Session, watched = false): PullRequest {
		const existing = store.get("prs", pr.id);
		const previous = prState.get(pr.id) ?? existing;
		const sessionIds = new Set(existing?.sessionIds ?? []);
		sessionIds.add(session.id);
		const taskId = existing?.taskId ?? taskOf(session.id)?.id;
		const saved = store.upsert("prs", { ...pr, sessionIds: [...sessionIds], sessionId: existing?.sessionId ?? session.id, watched: watched || existing?.watched || false, lastPolled: Date.now(), createdAt: previous?.createdAt ?? Date.now(), ...(taskId ? { taskId } : {}) });
		prState.set(pr.id, saved);
		for (const change of prTransitions(previous, pr)) {
			addInbox({ kind: "pr", sessionId: session.id, refId: pr.id, title: `PR #${pr.number} ${change}`, body: `${pr.repo}: ${pr.title}`, path: "#/prs" });
			if (change === "checks failed") {
				const failing = (pr.checks ?? []).filter((check) => ["failed", "error", "cancelled"].includes(check.state)).map((check) => check.name);
				if (saved.sessionId) sendToSession(saved.sessionId, { type: "user_message", deliverAs: "followUp", text: `[pi hub] CI failed on PR #${pr.number} (${pr.repo})${failing.length ? `: ${failing.slice(0, 6).join(", ")}` : ""}. Look at the failing checks with \`gh pr checks ${pr.number} --repo ${pr.repo}\` and fix them.` });
			}
			if (change === "merged" && taskId) {
				const task = store.get("tasks", taskId);
				const closed = task && task.status !== "done" ? store.patch("tasks", taskId, { status: "done", waitingFor: undefined, updatedAt: Date.now(), notes: [...(task.notes ?? []), { text: `PR #${pr.number} was merged.`, by: "hub", at: Date.now() }] }) : undefined;
				if (closed) finishTask(closed);
			}
		}
		return saved;
	}

	async function pollPrs() {
		if (!ghAvailable()) return;
		const cwds = new Map<string, Session>();
		const watched = new Map<string, { ref: PrRef; sessions: Session[] }>();
		for (const session of store.all("sessions")) {
			if (!session.online) continue;
			if (session.cwd && session.isGitRepo !== false) cwds.set(session.cwd, session);
			for (const ref of session.watchedPRs ?? []) {
				if (!isPrRef(ref)) continue;
				const entry = watched.get(prKey(ref)) ?? { ref, sessions: [] };
				entry.sessions.push(session);
				watched.set(prKey(ref), entry);
			}
		}
		for (const [cwd, session] of cwds) {
			const pr = await fetchPrForCwd(cwd);
			if (pr) recordPr(pr, session);
		}
		for (const { ref, sessions } of watched.values()) {
			const pr = await fetchPr(ref);
			if (pr) for (const session of sessions) recordPr(pr, session, true);
		}
	}

	async function watchPrs(sessionId: string, refs: unknown) {
		const session = store.get("sessions", sessionId);
		if (!session) return undefined;
		const current = (session.watchedPRs ?? []).filter(isPrRef);
		const known = new Set(current.map(prKey));
		const added: PrRef[] = [];
		for (const raw of (Array.isArray(refs) ? refs : []) as Partial<PrRef>[]) {
			const ref = { repo: raw?.repo, number: Number(raw?.number) };
			if (!isPrRef(ref) || known.has(prKey(ref))) continue;
			known.add(prKey(ref));
			added.push(ref);
		}
		if (!added.length) return { added: [], watched: current };
		const watchedPRs = [...current, ...added].slice(-50);
		store.patch("sessions", sessionId, { watchedPRs });
		store.appendEvent(sessionId, { kind: "pr_watch", text: `watching ${added.map((r) => `${r.repo}#${r.number}`).join(", ")}` });
		if (ghAvailable()) {
			void Promise.all(added.map(async (ref) => {
				const pr = await fetchPr(ref);
				const fresh = store.get("sessions", sessionId);
				if (pr && fresh) recordPr(pr, fresh, true);
			})).catch(() => {});
		}
		return { added, watched: watchedPRs };
	}

	async function readBody(req: IncomingMessage) {
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.length;
			if (size > BODY_LIMIT) throw Object.assign(new Error("body too large"), { status: 413 });
			chunks.push(chunk);
		}
		if (!chunks.length) return {};
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}

	function roleOf(req: IncomingMessage, url: URL) {
		const header = req.headers["x-hub-token"];
		const query = req.method === "GET" ? url.searchParams.get("token") : null;
		if (header === humanToken || query === humanToken) return "human";
		if (header === token) return "agent";
		return null;
	}

	function hostAllowed(req: IncomingMessage) {
		const host = String(req.headers.host ?? "");
		return host === `${HOST}:${actualPort}` || host === `localhost:${actualPort}`;
	}

	function sameOrigin(req: IncomingMessage) {
		const site = req.headers["sec-fetch-site"];
		if (site && !["same-origin", "none"].includes(site)) return false;
		const origin = req.headers.origin;
		if (!origin) return true;
		return origin === `http://${HOST}:${actualPort}` || origin === `http://localhost:${actualPort}`;
	}

	function json(res: ServerResponse, status: number, body: unknown): void {
		res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
		res.end(JSON.stringify(body));
	}

	function openSse(req: IncomingMessage, res: ServerResponse) {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
		res.write(": connected\n\n");
		const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);
		req.on("close", () => clearInterval(heartbeat));
	}

	const compiled = new Map<string, { stamp: number; code: string }>();

	function browserModule(file: string): string {
		const stamp = statSync(file).mtimeMs;
		const cached = compiled.get(file);
		if (cached?.stamp === stamp) return cached.code;
		const code = stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" });
		compiled.set(file, { stamp, code });
		return code;
	}

	function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL) {
		let path = decodeURIComponent(url.pathname);
		if (path === "/") path = "/index.html";
		const file = resolve(WEB_DIR, `.${path}`);
		if (!file.startsWith(resolve(WEB_DIR)) || !existsSync(file) || statSync(file).isDirectory()) {
			res.writeHead(404);
			res.end("not found");
			return;
		}
		if (extname(file) === ".ts") {
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
			res.end(browserModule(file));
			return;
		}
		const headers = { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" };
		res.writeHead(200, headers);
		res.end(readFileSync(file));
	}

	const routes: Route[] = [];
	const route = (method: string, pattern: string, handler: RouteHandler): void => {
		const keys: string[] = [];
		const regex = new RegExp(`^${pattern.replace(/:(\w+)/g, (_: string, key: string) => (keys.push(key), "([^/]+)"))}$`);
		routes.push({ method, regex, keys, handler, agent: AGENT_ROUTES.has(`${method} ${pattern}`) });
	};

	route("GET", "/api/health", () => ({ ok: true, version: HUB_VERSION, build: BUILD, pid: process.pid }));

	route("GET", "/api/state", () => ({
		...store.publicSnapshot(),
		config,
		hub: { version: HUB_VERSION, pid: process.pid, platform: process.platform, dir: HUB_DIR, gh: ghAvailable() },
	}));

	route("GET", "/api/stream", ({ req, res }) => {
		openSse(req, res);
		browsers.add(res);
		req.on("close", () => browsers.delete(res));
		return null;
	});

	route("GET", "/api/agent-config", () => ({ summaries: config.summaries, review: { contextLines: config.review.contextLines, lookahead: config.review.lookahead !== false } }));

	route("POST", "/api/open-dashboard", ({ body }) => {
		lastBrowserOpen = Date.now();
		openBrowserFn(`${baseUrl()}${typeof body.path === "string" && body.path.startsWith("#/") ? body.path : ""}`);
		return { ok: true };
	});

	route("PUT", "/api/config", ({ body }) => {
		config = mergeDeep(config, body);
		saveConfig(config);
		store.emit({ t: "config", config });
		for (const sessionId of channels.keys()) {
			sendToSession(sessionId, { type: "config", config });
			applyModel(sessionId);
			sendLookahead(sessionId);
		}
		return { config };
	});

	route("POST", "/api/sessions/register", ({ body }) => {
		if (!body.id) return [400, { error: "id required" }];
		const session = registerSession(body);
		announceWorkspaceSlots(workspaceKey(session));
		return { session, workspaceSlot: workspaceOrdinal(session) ?? null };
	});

	route("GET", "/api/sessions/:id/channel", ({ req, res, params }) => {
		const session = store.get("sessions", params.id);
		if (!session) return [404, { error: "unknown session" }];
		openSse(req, res);
		const set = channels.get(params.id) ?? new Set();
		set.add(res);
		channels.set(params.id, set);
		markOnline(params.id, true);
		applyModel(params.id);
		sendLookahead(params.id, true);
		req.on("close", () => {
			set.delete(res);
			if (!set.size) markOnline(params.id, false);
		});
		return null;
	});

	route("POST", "/api/sessions/:id/events", ({ body, params }) => {
		for (const event of body.events ?? []) handleEvent(params.id, event);
		store.patch("sessions", params.id, { lastSeen: Date.now() });
		return { ok: true };
	});

	route("POST", "/api/sessions/:id/state", ({ body, params }) => {
		const userPicked = body.modelPicked === "user" && store.get("sessions", params.id)?.modelChoice !== "@own";
		const session = store.patch("sessions", params.id, { ...pick(body, STATE_FIELDS), ...(userPicked ? { modelChoice: "@own" } : {}), lastSeen: Date.now() });
		return session ? { session } : [404, { error: "unknown session" }];
	});

	route("POST", "/api/sessions/:id/watch-prs", async ({ params, body }) => {
		const result = await watchPrs(params.id, body.refs);
		return result ?? [404, { error: "unknown session" }];
	});

	let discoveryCache: { at: number; processes: DiscoveredProcess[] } = { at: 0, processes: [] };
	async function discovered() {
		if (Date.now() - discoveryCache.at < 4000) return discoveryCache.processes;
		const connectedPids = new Set(store.all("sessions").filter((s) => s.online && s.pid).map((s) => Number(s.pid)));
		const processes = await (async () => discover(connectedPids))().catch((): DiscoveredProcess[] => []);
		discoveryCache = { at: Date.now(), processes };
		return processes;
	}

	route("GET", "/api/workspaces", async () => {
		const online = store.all("sessions").filter((s) => s.online);
		interface WorkspaceGroup {
			key: string;
			path: string | undefined;
			title: string;
			sessions: { id: string; slot: number | null }[];
			unconnected: DiscoveredProcess[];
		}
		const groups = new Map<string, WorkspaceGroup>();
		const group = (key: string, path: string | undefined): WorkspaceGroup => {
			const existing = groups.get(key);
			if (existing) return existing;
			const created: WorkspaceGroup = { key, path, title: String(path ?? key).split(/[\\/]/).filter(Boolean).pop() ?? key, sessions: [], unconnected: [] };
			groups.set(key, created);
			return created;
		};
		for (const session of online) group(workspaceKey(session), session.repoRoot || session.cwd).sessions.push({ id: session.id, slot: workspaceOrdinal(session)?.ordinal ?? null });
		const roots = online.map((s) => ({ key: workspaceKey(s), root: pathKey(s.repoRoot || s.cwd || "") })).sort((a, b) => b.root.length - a.root.length);
		for (const proc of await discovered()) {
			if (proc.connected || !proc.cwd) continue;
			const cwdKey = pathKey(proc.cwd);
			const owner = roots.find((r) => cwdKey === r.root || cwdKey.startsWith(`${r.root}/`));
			group(owner?.key ?? cwdKey, owner ? undefined : proc.cwd).unconnected.push(proc);
		}
		const workspaces = [...groups.values()].sort((a, b) => b.sessions.length + b.unconnected.length - (a.sessions.length + a.unconnected.length) || a.title.localeCompare(b.title));
		return { workspaces, unconnected: workspaces.reduce((n, w) => n + w.unconnected.length, 0) };
	});

	route("DELETE", "/api/sessions/:id", ({ params }) => {
		store.forgetSession(params.id);
		return { ok: true };
	});

	route("GET", "/api/sessions/:id/events", ({ params, url }) => ({ events: store.sessionEvents(params.id, Number(url.searchParams.get("limit") ?? 200)) }));

	route("GET", "/api/sessions/:id/changes", ({ params }) => {
		const files = [];
		for (const [absPath, baseline] of store.sessionBaselines(params.id)) {
			let current = "";
			let exists = false;
			try {
				current = readFileSync(absPath, "utf8");
				exists = true;
			} catch {}
			const session = store.get("sessions", params.id);
			files.push({ absPath, path: toPosix(session?.cwd ? relative(session.cwd, absPath) : absPath), baseline, current, exists, changed: baseline !== current });
		}
		return { files };
	});

	route("POST", "/api/sessions/:id/message", ({ params, body }) => {
		const session = store.get("sessions", params.id);
		if (!session) return [404, { error: "unknown session" }];
		const message = store.upsert("messages", { id: newId("msg"), from: "human", fromName: "you", to: params.id, body: body.text, deliverAs: body.deliverAs ?? "steer", createdAt: Date.now() });
		const delivered = sendToSession(params.id, { type: "user_message", text: body.text, deliverAs: body.deliverAs ?? "steer", messageId: message.id });
		store.appendEvent(params.id, { kind: "message_in", text: `you: ${excerpt(body.text, 400)}` });
		return { delivered };
	});

	route("POST", "/api/broadcast", ({ body }) => {
		const targets = store.all("sessions").filter((s) => s.online);
		for (const session of targets) {
			sendToSession(session.id, { type: "user_message", text: body.text, deliverAs: body.deliverAs ?? "followUp" });
			store.appendEvent(session.id, { kind: "message_in", text: `you (broadcast): ${excerpt(body.text, 400)}` });
		}
		store.upsert("messages", { id: newId("msg"), from: "human", fromName: "you", to: "*", body: body.text, createdAt: Date.now() });
		return { delivered: targets.length };
	});

	route("POST", "/api/sessions/:id/abort", ({ params }) => ({ delivered: sendToSession(params.id, { type: "abort" }) }));
	route("POST", "/api/sessions/:id/summarize", ({ params }) => ({ delivered: sendToSession(params.id, { type: "summarize" }) }));
	route("POST", "/api/sessions/:id/trust", ({ params, body }) => {
		const minutes = Number(body.minutes) || 0;
		const session = store.patch("sessions", params.id, { trust: body.mode === "auto" ? "auto" : "review", trustUntil: body.mode === "auto" && minutes > 0 ? Date.now() + minutes * 60_000 : undefined, trustMinutes: body.mode === "auto" && minutes > 0 ? minutes : undefined });
		if (session) sendToSession(params.id, { type: "trust", mode: session.trust });
		return { session };
	});
	route("POST", "/api/sessions/:id/mode", ({ params, body }) => {
		const session = store.patch("sessions", params.id, { reviewMode: body.mode === "checkpoint" ? "checkpoint" : "gate" });
		if (session) sendToSession(params.id, { type: "mode", mode: session.reviewMode });
		return { session };
	});
	route("POST", "/api/sessions/:id/model", ({ params, body }) => {
		if (!store.get("sessions", params.id)) return [404, { error: "unknown session" }];
		const session = store.patch("sessions", params.id, { modelChoice: typeof body.model === "string" ? body.model.trim().slice(0, 200) : "" });
		applyModel(params.id);
		return { session, wanted: wantedModel(session) };
	});
	route("POST", "/api/sessions/:id/focus", async ({ params }) => {
		const session = store.get("sessions", params.id);
		if (!session) return [404, { error: "unknown session" }];
		return { steps: await focusSession(session) };
	});
	route("POST", "/api/sessions/:id/rename", ({ params, body }) => {
		const session = store.patch("sessions", params.id, { name: body.name });
		if (session) sendToSession(params.id, { type: "rename", name: body.name });
		return { session };
	});

	route("POST", "/api/reviews", ({ body }) => {
		const review = createReview(body);
		if (!review) return [500, { error: "review could not be created" }];
		return { id: review.id, status: review.status, auto: review.auto, conflicts: review.conflicts };
	});
	route("GET", "/api/reviews/:id", ({ params }) => {
		const review = store.get("reviews", params.id);
		return review ? { review } : [404, { error: "review not found" }];
	});
	route("POST", "/api/reviews/:id/decision", ({ params, body }) => {
		const result = decideReview(params.id, body);
		return [result.status, result.body];
	});
	route("POST", "/api/reviews/:id/ask", ({ params, body }) => {
		const review = store.get("reviews", params.id);
		if (!review || review.status !== "pending") return [409, { error: "review not pending" }];
		const chat: ChatEntry[] = [...review.chat, { role: "user", kind: "ask", text: body.text ?? "", at: Date.now(), lineComments: body.lineComments }];
		store.patch("reviews", params.id, { chat, status: "thinking" });
		const delivered = sendToSession(review.sessionId, { type: "review_ask", reviewId: params.id, text: body.text, lineComments: body.lineComments ?? [] });
		if (!delivered) store.patch("reviews", params.id, { status: "pending", chat: [...chat, { role: "system", text: "Agent is offline.", at: Date.now() }] });
		return { delivered };
	});
	route("POST", "/api/reviews/:id/revise", ({ params, body }) => {
		const review = store.get("reviews", params.id);
		if (!review || review.status !== "pending") return [409, { error: "review not pending" }];
		const chat: ChatEntry[] = [...review.chat, { role: "user", kind: "revise", text: body.text ?? "", at: Date.now(), lineComments: body.lineComments }];
		store.patch("reviews", params.id, { chat, status: "thinking" });
		const delivered = sendToSession(review.sessionId, { type: "review_revise", reviewId: params.id, text: body.text, lineComments: body.lineComments ?? [] });
		if (!delivered) store.patch("reviews", params.id, { status: "pending", chat: [...chat, { role: "system", text: "Agent is offline.", at: Date.now() }] });
		return { delivered };
	});
	route("POST", "/api/reviews/:id/chat", ({ params, body }) => {
		const review = store.get("reviews", params.id);
		if (!review) return [404, { error: "review not found" }];
		const status = review.status === "thinking" && body.done !== false ? "pending" : review.status;
		store.patch("reviews", params.id, { chat: [...review.chat, { role: body.role ?? "agent", text: body.text ?? "", at: Date.now() }], status });
		return { ok: true };
	});
	route("POST", "/api/reviews/:id/revision", ({ params, body }) => {
		const review = store.get("reviews", params.id);
		if (!review) return [404, { error: "review not found" }];
		if (!["pending", "thinking", "buffered"].includes(review.status)) return [409, { error: `review is ${review.status}` }];
		const revisions = [...review.revisions, { n: review.revisions.length + 1, content: body.content, note: body.note ?? "revised", by: body.by ?? "agent", at: Date.now() }];
		const chat = body.note ? [...review.chat, { role: "agent", text: body.note, at: Date.now(), revision: revisions.length }] : review.chat;
		const oldContent = typeof body.oldContent === "string" ? body.oldContent : review.oldContent;
		store.patch("reviews", params.id, { revisions, chat, oldContent, stats: lineStats(oldContent ?? "", body.content ?? ""), status: review.status === "thinking" ? "pending" : review.status });
		updateRisk(params.id);
		scheduleEvidence(params.id);
		if (review.status !== "buffered") notify({ kind: "review", title: `Revision v${revisions.length}: ${review.path}`, body: body.note ?? "", path: `#/review/${params.id}` });
		return { revision: revisions.length };
	});
	route("POST", "/api/reviews/:id/promote", ({ params }) => {
		const review = store.get("reviews", params.id);
		if (!review) return [404, { error: "review not found" }];
		if (review.status !== "buffered") return { status: review.status };
		const promoted = store.patch("reviews", params.id, { status: "pending", conflicts: findConflicts(review.sessionId, review.absPath), lockedBy: lockFor(review.sessionId, review.absPath) });
		updateRisk(params.id);
		if (promoted) announceReview(promoted);
		return { status: "pending" };
	});
	route("POST", "/api/reviews/:id/cancel", ({ params, body }) => {
		const review = store.get("reviews", params.id);
		if (!review) return [404, { error: "review not found" }];
		if (["pending", "thinking", "stale", "buffered"].includes(review.status)) store.patch("reviews", params.id, { status: "cancelled", cancelReason: body.reason });
		releaseLocks(params.id);
		resolveInbox((item) => item.refId === params.id && item.kind === "review", { outcome: "cancelled" });
		refreshWaiting(review.sessionId);
		return { ok: true };
	});
	route("POST", "/api/reviews/:id/applied", ({ params, body }) => {
		const review = store.patch("reviews", params.id, { applied: body.ok !== false, applyError: body.error });
		if (review && body.ok !== false) {
			knowledge.touchPath(review.absPath);
			knowledge.markStale(review.absPath, { reviewId: params.id, path: review.path });
		}
		return review ? { ok: true } : [404, { error: "review not found" }];
	});

	route("POST", "/api/changesets", ({ body }) => {
		const files = (body.files ?? []).filter((f) => f && typeof f.path === "string");
		if (!files.length) return { id: null };
		const session = store.get("sessions", body.sessionId);
		const stats = files.reduce(
			(acc, f) => {
				const s = lineStats(f.before ?? "", f.after ?? "");
				return { added: acc.added + s.added, removed: acc.removed + s.removed };
			},
			{ added: 0, removed: 0 },
		);
		const changeset = store.upsert("changesets", {
			id: newId("cs"),
			sessionId: body.sessionId,
			kind: body.kind === "turn" ? "turn" : "bash",
			title: excerpt(body.title ?? "", 200),
			root: body.root,
			files: files.map((f) => ({ ...f, absPath: join(body.root ?? session?.cwd ?? "", f.path) })),
			stats,
			status: "open",
			...taskTag(body.sessionId ?? ""),
			createdAt: Date.now(),
		});
		for (const f of changeset.files) knowledge.markStale(f.absPath, { changesetId: changeset.id, path: f.path });
		if (changeset.kind === "turn" && config.review?.testEvidence !== false) {
			const plan = evidencePlan(session);
			if (plan) {
				const started = runTests({ sessionId: body.sessionId, cwd: plan.cwd, command: plan.command, source: "changeset", extra: { changesetId: changeset.id, ...(changeset.taskId ? { taskId: changeset.taskId } : {}) } });
				if (started.status === 200) store.patch("changesets", changeset.id, { evidence: { testRunId: started.body.id, command: plan.command } });
			}
		}
		for (const f of changeset.files) touchFile(changeset.sessionId, f.absPath);
		const label = changeset.kind === "turn" ? "Turn changes" : "Changes made by bash";
		addInbox({ kind: "changeset", sessionId: body.sessionId, refId: changeset.id, title: `${label}: ${files.length} file${files.length === 1 ? "" : "s"} (+${stats.added} −${stats.removed})`, body: changeset.title, path: `#/changeset/${changeset.id}` });
		store.appendEvent(changeset.sessionId, { kind: "changeset", text: `${label}: ${files.map((f) => f.path).slice(0, 6).join(", ")}`, changesetId: changeset.id });
		knowledge.touchPath(changeset.root);
		requestExplain("changesets", changeset.id);
		return { id: changeset.id };
	});
	route("POST", "/api/reviews/:id/explain", ({ params }) => requestExplain("reviews", params.id, { force: true }) ?? [404, { error: "review not found" }]);
	route("POST", "/api/reviews/:id/diagram", ({ params, body }) => saveDiagram("reviews", params.id, body));
	route("POST", "/api/changesets/:id/explain", ({ params }) => requestExplain("changesets", params.id, { force: true }) ?? [404, { error: "changeset not found" }]);
	route("POST", "/api/changesets/:id/diagram", ({ params, body }) => saveDiagram("changesets", params.id, body));
	route("GET", "/api/changesets/:id", ({ params }) => {
		const changeset = store.get("changesets", params.id);
		return changeset ? { changeset } : [404, { error: "changeset not found" }];
	});
	route("POST", "/api/changesets/:id/feedback", ({ params, body }) => {
		const changeset = store.get("changesets", params.id);
		if (!changeset) return [404, { error: "changeset not found" }];
		const comments = (Array.isArray(body.lineComments) ? body.lineComments : []).filter((c) => Boolean(c?.path && c?.text)).slice(0, 50);
		const text = String(body.text ?? "").trim();
		if (!text && !comments.length) return [400, { error: "write what should change" }];
		const lines = [`[pi hub] The reviewer sent back your ${changeset.kind === "turn" ? "turn" : "bash"} changes (${changeset.files.map((f) => f.path).slice(0, 6).join(", ")}). They are still on disk; change them as asked.`];
		if (text) lines.push(`Reviewer: ${text}`);
		for (const comment of comments) lines.push(`- ${comment.path}${comment.line ? `:${comment.line}` : ""}: ${comment.text}`);
		const feedback = [...(changeset.feedback ?? []), { text, lineComments: comments, at: Date.now() }];
		store.patch("changesets", params.id, { feedback });
		const delivered = sendToSession(changeset.sessionId, { type: "user_message", text: lines.join("\n"), deliverAs: "followUp" });
		store.appendEvent(changeset.sessionId, { kind: "changeset", text: `sent back: ${excerpt(text || comments[0]?.text, 200)}`, changesetId: changeset.id });
		return { delivered };
	});
	route("POST", "/api/changesets/:id/resolve", ({ params, body }) => {
		const changeset = store.get("changesets", params.id);
		if (!changeset) return [404, { error: "changeset not found" }];
		if (changeset.status !== "open") return [409, { error: `changeset is ${changeset.status}` }];
		const outcomes: { path: string; result: string }[] = [];
		for (const change of body.files ?? []) {
			const file = changeset.files.find((f) => f.path === change.path);
			if (!file || file.binary || file.tooLarge) continue;
			let current: string | null = null;
			try {
				current = existsSync(file.absPath) ? readFileSync(file.absPath, "utf8") : null;
			} catch {}
			if (current !== file.after) {
				outcomes.push({ path: file.path, result: "skipped: changed again since the snapshot" });
				continue;
			}
			try {
				if (change.content === null || change.content === undefined) {
					if (existsSync(file.absPath)) unlinkSync(file.absPath);
				} else {
					mkdirSync(dirname(file.absPath), { recursive: true });
					writeFileSync(file.absPath, change.content);
				}
				outcomes.push({ path: file.path, result: change.content === file.before ? "reverted" : "partially reverted" });
			} catch (error) {
				outcomes.push({ path: file.path, result: `failed: ${error instanceof Error ? error.message : String(error)}` });
			}
		}
		const reverted = outcomes.filter((o) => o.result.endsWith("reverted"));
		const requested = (body.files ?? []).length;
		const status = reverted.length ? (reverted.length === changeset.files.length && reverted.every((o) => o.result === "reverted") ? "reverted" : "partial") : requested ? "open" : "accepted";
		store.patch("changesets", params.id, { status, outcomes, comment: body.comment, decidedAt: Date.now() });
		resolveInbox((item) => item.refId === params.id && item.kind === "changeset", { outcome: status });
		const lines: string[] = [];
		if (reverted.length) lines.push(`The reviewer reverted changes in: ${reverted.map((o) => `${o.path} (${o.result})`).join(", ")}. Re-read those files before editing them again.`);
		const skipped = outcomes.filter((o) => o.result.startsWith("skipped") || o.result.startsWith("failed"));
		if (skipped.length) lines.push(`Could not revert: ${skipped.map((o) => `${o.path} (${o.result})`).join(", ")}.`);
		if (body.comment?.trim()) lines.push(`Reviewer note: ${body.comment.trim()}`);
		const delivered = lines.length ? sendToSession(changeset.sessionId, { type: "review_feedback", text: `[pi hub] ${changeset.kind === "turn" ? "Turn" : "Bash"} changes reviewed.\n${lines.join("\n")}` }) : false;
		store.appendEvent(changeset.sessionId, { kind: "changeset", text: `changes ${status}${reverted.length ? `: ${reverted.map((o) => o.path).join(", ")}` : ""}`, changesetId: changeset.id });
		return { status, outcomes, delivered };
	});

	route("POST", "/api/questions", ({ body }) => {
		const sessionId = body.sessionId ?? "";
		const item = addInbox({ kind: "question", sessionId, title: excerpt(body.question, 120), body: body.question, options: body.options ?? [], path: `#/inbox` });
		store.patch("sessions", sessionId, { status: "waiting" });
		store.appendEvent(sessionId, { kind: "question", text: excerpt(body.question, 400) });
		maybeOpenBrowser("#/inbox");
		return { id: item.id };
	});
	route("POST", "/api/inbox/:id/answer", ({ params, body }) => {
		const item = store.get("inbox", params.id);
		if (!item || item.kind !== "question" || item.resolved) return [409, { error: "question not open" }];
		store.patch("inbox", params.id, { resolved: true, resolvedAt: Date.now(), answer: body.text, outcome: "answered" });
		const askedBy = item.sessionId ?? "";
		const delivered = sendToSession(askedBy, { type: "answer", questionId: params.id, text: body.text });
		store.appendEvent(askedBy, { kind: "answer", text: `you: ${excerpt(body.text, 300)}` });
		refreshWaiting(askedBy);
		return { delivered };
	});
	route("GET", "/api/inbox/:id", ({ params }) => {
		const item = store.get("inbox", params.id);
		return item ? { item } : [404, { error: "not found" }];
	});
	route("POST", "/api/inbox/:id/resolve", ({ params, body }) => {
		const item = store.get("inbox", params.id);
		if (!item) return [404, { error: "not found" }];
		store.patch("inbox", params.id, { resolved: true, resolvedAt: Date.now(), outcome: body.outcome ?? "dismissed", answer: body.answer ?? item.answer });
		if (item.kind === "question" && item.sessionId) refreshWaiting(item.sessionId);
		return { ok: true };
	});
	route("POST", "/api/inbox/resolve-all", ({ body }) => {
		resolveInbox((item) => !["review", "question"].includes(item.kind) && (!body.kind || item.kind === body.kind), { outcome: "dismissed" });
		return { ok: true };
	});

	route("GET", "/api/agents", () => ({
		agents: store
			.all("sessions")
			.filter((s) => s.online)
			.map((s) => ({
				id: s.id,
				name: sessionLabel(s),
				color: s.color?.name,
				cwd: s.cwd,
				repo: s.repo,
				branch: s.branch,
				status: s.status,
				task: s.currentPrompt,
				progress: s.progress,
				summary: s.summary?.text,
				files: [...new Set([...store.all("reviews").filter((r) => r.sessionId === s.id && ["pending", "thinking"].includes(r.status)).map((r) => r.absPath), ...(s.filesTouched ?? []).slice(-15)])],
			})),
	}));
	route("POST", "/api/messages", ({ body }) => {
		const from = body.from ?? "";
		const fromSession = store.get("sessions", from);
		const fromName = sessionLabel(fromSession) ?? from;
		if (String(body.to).toLowerCase() === "human") {
			const message = store.upsert("messages", { id: newId("msg"), from, fromName, to: "human", body: body.body, createdAt: Date.now() });
			addInbox({ kind: "message", sessionId: from, title: `Message from ${fromName}`, body: body.body, refId: message.id, path: "#/inbox" });
			store.appendEvent(from, { kind: "message_out", text: `→ you: ${excerpt(body.body, 400)}` });
			return { delivered: true, to: "human" };
		}
		const target = findSession(body.to ?? "");
		if (!target) return [404, { error: `no agent named ${body.to}` }];
		store.upsert("messages", { id: newId("msg"), from, fromName, to: target.id, toName: sessionLabel(target), body: body.body, createdAt: Date.now() });
		const delivered = sendToSession(target.id, { type: "agent_message", from, fromName, body: body.body });
		store.appendEvent(from, { kind: "message_out", text: `→ ${sessionLabel(target)}: ${excerpt(body.body, 400)}` });
		store.appendEvent(target.id, { kind: "message_in", text: `${fromName}: ${excerpt(body.body, 400)}` });
		return { delivered, to: target.id, toName: sessionLabel(target) };
	});

	route("GET", "/api/tasks", () => ({ tasks: store.all("tasks") }));
	route("GET", "/api/tasks/:id/knowledge", ({ params }) => (store.get("tasks", params.id) ? { items: knowledge.learnedFor(params.id) } : [404, { error: "task not found" }]));
	route("POST", "/api/tasks", ({ body }) => {
		const task = store.upsert("tasks", { id: newId("task"), status: "todo", deps: [], createdAt: Date.now(), notes: [], ...(body as Partial<Task>) });
		if (task.owner) sendToSession(task.owner, { type: "task_assigned", task });
		return { task };
	});
	route("PATCH", "/api/tasks/:id", ({ params, body, role }) => {
		const previous = store.get("tasks", params.id);
		if (!previous) return [404, { error: "task not found" }];
		const notes = body.note ? [...(previous.notes ?? []), { text: body.note, by: body.by ?? "human", at: Date.now() }] : previous.notes;
		const { note: _note, by: _by, learned: _learned, links: _links, sessionId: _sessionId, ...rest } = body;
		const fields = rest as Partial<Task> & Record<string, unknown>;
		const session = role === "agent" ? store.get("sessions", body.sessionId ?? body.by) : undefined;
		let gate: DoneGate | undefined;
		if (role === "agent") {
			const actor = body.sessionId ?? body.by;
			const unknown = Object.keys(fields).filter((key) => !["status", "owner", "deps"].includes(key));
			if (unknown.length) return [403, { error: `agents can change a task's status, owner, deps and notes, not ${unknown.join(", ")}` }];
			if (fields.owner !== undefined && fields.owner !== actor) return [403, { error: "agents can only assign a task to themselves" }];
			if (previous.owner && previous.owner !== actor && fields.status !== undefined) return [403, { error: "this task belongs to another agent" }];
			if (fields.status === "done" && previous.status !== "done") {
				gate = doneGate(store.all("testRuns").filter((run) => run.taskId === params.id));
				if ("reject" in gate) return [409, { error: `not done yet: ${gate.reject}. Fix the tests, run them again, then mark it done.` }];
				fields.status = gate.status;
				fields.waitingFor = gate.status === "review" ? gate.reason : undefined;
			}
		} else if (fields.status && fields.status !== "review") fields.waitingFor = undefined;
		const knowledgeAdded = (Array.isArray(body.learned) && body.learned.length) || (Array.isArray(body.links) && body.links.length) ? knowledge.recordLearned({ taskId: params.id, notes: body.learned, links: body.links, role, session, name: session ? sessionLabel(session) : undefined }) : { added: [], errors: [] };
		const task = store.patch("tasks", params.id, { ...fields, notes, updatedAt: Date.now() });
		if (!task) return [404, { error: "task not found" }];
		if (fields.owner && fields.owner !== previous.owner) {
			if (role !== "agent") sendToSession(fields.owner, { type: "task_assigned", task });
			applyModel(fields.owner);
		}
		if (task.status === "done" && previous.status !== "done") finishTask(task);
		return { task, knowledge: { added: knowledgeAdded.added.length, errors: knowledgeAdded.errors, recorded: knowledge.learnedFor(params.id).length } };
	});
	route("DELETE", "/api/tasks/:id", ({ params }) => {
		store.remove("tasks", params.id);
		for (const task of store.all("tasks")) {
			if ((task.deps ?? []).includes(params.id)) store.patch("tasks", task.id, { deps: (task.deps ?? []).filter((d) => d !== params.id) });
		}
		return { ok: true };
	});

	route("GET", "/api/tasks/:id/work", ({ params }) => {
		if (!store.get("tasks", params.id)) return [404, { error: "task not found" }];
		const mine = <K extends "reviews" | "changesets" | "testRuns" | "prs" | "results">(coll: K): Collections[K][] => (store.all(coll) as Collections[K][]).filter((item) => item.taskId === params.id).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
		return {
			reviews: mine("reviews").map((r) => ({ id: r.id, path: r.path, status: r.status, stats: r.stats, risk: r.risk?.level, evidence: r.evidence?.status, createdAt: r.createdAt })),
			changesets: mine("changesets").map((c) => ({ id: c.id, title: c.title, kind: c.kind, status: c.status, files: c.files.length, stats: c.stats, createdAt: c.createdAt })),
			testRuns: mine("testRuns").map((t) => ({ id: t.id, command: t.command, status: t.status, source: t.source, summary: t.summary, createdAt: t.createdAt })),
			prs: mine("prs").map((p) => ({ id: p.id, repo: p.repo, number: p.number, title: p.title, state: p.state, checksState: p.checksState, url: p.url })),
			results: mine("results").map((r) => ({ id: r.id, text: excerpt(r.text, 300), cost: r.cost, createdAt: r.createdAt })),
		};
	});
	route("POST", "/api/tasks/:id/worktree/remove", ({ params }) => {
		const task = store.get("tasks", params.id);
		if (!task?.worktree?.path) return [404, { error: "this task has no worktree" }];
		const { path, branch, repoRoot } = task.worktree;
		const removed = spawnSync("git", ["-C", repoRoot ?? path, "worktree", "remove", path], { encoding: "utf8", windowsHide: true });
		if (removed.status !== 0) return [409, { error: (removed.stderr || "git worktree remove failed").trim() }];
		const deleted = branch && repoRoot ? spawnSync("git", ["-C", repoRoot, "branch", "-d", branch], { encoding: "utf8", windowsHide: true }) : undefined;
		store.patch("tasks", params.id, { worktree: undefined, notes: [...(task.notes ?? []), { text: `Removed worktree ${path}${deleted?.status === 0 ? ` and branch ${branch}` : ""}.`, by: "human", at: Date.now() }] });
		resolveInbox((item) => item.kind === "cleanup" && item.refId === params.id, { outcome: "removed" });
		return { ok: true, branchDeleted: deleted?.status === 0, branchError: deleted && deleted.status !== 0 ? (deleted.stderr || "").trim() : undefined };
	});
	route("POST", "/api/reviews/approve-safe", () => {
		const approved: { id: string; path: string; delivered: unknown }[] = [];
		for (const review of store.all("reviews")) {
			if (review.status !== "pending" || review.lockedBy || review.risk?.level !== "low" || review.evidence?.status !== "passed") continue;
			const result = decideReview(review.id, { decision: "approve" });
			if (result.status === 200) approved.push({ id: review.id, path: review.path, delivered: (result.body as { delivered?: boolean }).delivered });
		}
		return { approved };
	});
	route("POST", "/api/knowledge/notes/:id/confirm", ({ params }) => (knowledge.confirmNote(params.id) ? { ok: true } : [404, { error: "note not found" }]));
	route("POST", "/api/tests/run", ({ body }) => {
		const result = runTests(body);
		return [result.status, result.body];
	});
	route("POST", "/api/tests/:id/stop", ({ params }) => {
		const child = runningTests.get(params.id);
		if (child) child.kill();
		return { ok: Boolean(child) };
	});
	route("POST", "/api/tests/ingest", ({ body }) => {
		const id = newId("tr");
		const run = finishTestRun(id, { command: body.command ?? "", output: body.output ?? "", exitCode: body.exitCode, sessionId: body.sessionId, cwd: body.cwd, source: "agent" });
		return { id: run.id, status: run.status };
	});
	route("GET", "/api/tests/:id", ({ params }) => {
		const run = store.get("testRuns", params.id);
		return run ? { run } : [404, { error: "not found" }];
	});
	route("GET", "/api/tests-default", ({ url }) => {
		const cwd = url.searchParams.get("cwd");
		if (!cwd || !existsSync(cwd)) return { command: "" };
		return { command: defaultTestCommand(readdirSync(cwd)) };
	});

	const agentSession = (role: Role, body: RequestBody): Session | undefined => (role === "agent" ? store.get("sessions", body.sessionId) : undefined);
	const knowledgeResult = (result: NoteResult | LinkResult): unknown => (result.error !== undefined ? [result.status, { error: result.error }] : result);

	route("GET", "/api/knowledge/view", ({ url }) => {
		const view = knowledge.view(url.searchParams.get("focus") || ROOT_ID);
		return view ? { ...view, docsDir: knowledge.dir } : [404, { error: "not in the graph" }];
	});
	route("GET", "/api/knowledge/search", ({ url }) => ({ results: knowledge.search(url.searchParams.get("q") ?? "") }));
	route("GET", "/api/knowledge/context", ({ url }) => {
		const found = knowledge.describe(url.searchParams.get("target") ?? "", store.get("sessions", url.searchParams.get("session") ?? undefined));
		return found ?? [404, { error: `nothing in the graph matches "${url.searchParams.get("target")}"` }];
	});
	route("GET", "/api/knowledge/brief", ({ url }) => {
		const path = url.searchParams.get("path") ?? "";
		const session = store.get("sessions", url.searchParams.get("session") ?? "");
		const task = session ? taskOf(session.id) : undefined;
		const focus = { files: session?.filesTouched ?? [], text: [task?.title, task?.description, session?.currentPrompt].filter(Boolean).join(" ") };
		return { text: knowledge.briefForPath(path), notes: knowledge.notesForPrompt(path, focus), contracts: knowledge.contractsFor(path) };
	});
	route("POST", "/api/knowledge/repos", async ({ body }) => {
		const path = String(body.path ?? "").trim();
		if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) return [400, { error: "path must be an existing absolute folder" }];
		return { repo: await knowledge.addRepo(path) };
	});
	route("DELETE", "/api/knowledge/repos/:id", ({ params }) => {
		knowledge.removeRepo(params.id);
		return { ok: true };
	});
	route("POST", "/api/knowledge/scan", ({ body }) => {
		const repos = body.repo ? store.all("repos").filter((r) => r.id === body.repo) : store.all("repos");
		for (const repo of repos) knowledge.schedule(repo.id, 10);
		return { scanning: repos.length };
	});
	route("POST", "/api/knowledge/notes", ({ body, role }) => {
		const session = agentSession(role, body);
		return knowledgeResult(knowledge.addNote({ target: body.target, text: body.text, role, session, name: session ? sessionLabel(session) : undefined, taskId: body.taskId }));
	});
	route("DELETE", "/api/knowledge/notes/:id", ({ params }) => {
		store.remove("notes", params.id);
		return { ok: true };
	});
	route("POST", "/api/knowledge/links", ({ body, role }) => {
		const session = agentSession(role, body);
		return knowledgeResult(knowledge.addLink({ from: body.from, to: body.to, label: body.label, role, session, name: session ? sessionLabel(session) : undefined, taskId: body.taskId }));
	});
	route("DELETE", "/api/knowledge/links/:id", ({ params }) => {
		store.remove("graphLinks", params.id);
		return { ok: true };
	});
	route("POST", "/api/knowledge/ask", ({ body }) => {
		const target = String(body.target ?? ROOT_ID);
		const repo = knowledge.repoOf(target);
		const candidates = store.all("sessions").filter((s) => s.online && (!repo || knowledge.repoForPath(s.repoRoot || s.cwd || "")?.id === repo || store.get("repos", repo)?.name === s.repo));
		const session = candidates.find((s) => s.status === "idle") ?? candidates[0];
		if (!session) return [409, { error: "No connected agent is working in this repository." }];
		const text = `Study "${knowledge.labelOf(target) ?? target}" (graph node ${target}) without changing any code. Then record what you learn with the hub_knowledge tool: a short note on what each important part is responsible for, and a link for any relationship between systems that static scanning would miss.`;
		return { delivered: sendToSession(session.id, { type: "user_message", text, deliverAs: "followUp" }), sessionId: session.id };
	});

	route("POST", "/api/prs/refresh", async () => {
		await pollPrs();
		return { prs: store.all("prs") };
	});

	route("POST", "/api/spawn", async ({ body }) => {
		let cwd = body.cwd && isAbsolute(body.cwd) ? body.cwd : undefined;
		if (!cwd || !existsSync(cwd)) return [400, { error: "cwd must be an existing absolute path" }];
		const task = body.taskId ? store.get("tasks", body.taskId) : undefined;
		let worktree: { path: string; branch: string; repoRoot: string } | undefined;
		if (body.worktree) {
			const created = createWorktree(cwd, body.name || task?.title || "agent");
			if ("error" in created) return [400, { error: `worktree: ${created.error}` }];
			worktree = created;
			cwd = created.path;
		}
		const workdir = cwd;
		const prompt = body.prompt?.trim()
			? body.prompt
			: task
				? `Work on task ${task.id}: "${task.title}". ${task.description ?? ""}\nUse the hub_tasks tool to update its status as you go, and when you finish, pass what you learned about the code in learned and links so it is drawn on the knowledge graph.`.trim()
				: "";
		pendingSpawns.push({ cwd: pathKey(workdir), trust: body.trust === "auto" ? "auto" : "review", mode: body.mode === "checkpoint" ? "checkpoint" : "gate", taskId: task?.id, expires: Date.now() + 10 * 60_000 });
		const reference = store.all("sessions").find((s) => s.online && s.tmuxSocket);
		const spawnModel = (typeof body.model === "string" && body.model.trim()) || task?.model || "";
		const extraArgs = spawnModel ? ["--model", spawnModel] : [];
		if (task && worktree) store.patch("tasks", task.id, { worktree: { path: worktree.path, branch: worktree.branch, repoRoot: worktree.repoRoot } });
		const result = await spawnAgent({ cwd: workdir, prompt: prompt ?? "", name: body.name || task?.title, piCommand: config.piCommand ?? "pi", tmuxSocket: reference?.tmuxSocket, termProgram: reference?.termProgram, extraArgs });
		log(`spawn ${cwd} via ${result.via} ok=${result.ok}`);
		return { ...result, cwd, branch: worktree?.branch };
	});

	route("POST", "/api/results/:id/delete", ({ params }) => {
		store.remove("results", params.id);
		return { ok: true };
	});

	route("POST", "/api/shutdown", () => {
		setTimeout(() => close().then(() => onShutdown?.()), 50);
		return { ok: true };
	});

	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", `http://${HOST}`);
			if (!hostAllowed(req)) return json(res, 421, { error: "unexpected host" });
			if (!url.pathname.startsWith("/api/")) return serveStatic(req, res, url);
			const role = url.pathname === "/api/health" ? "public" : roleOf(req, url);
			if (!role) return json(res, 401, { error: "unauthorized" });
			if (req.method !== "GET" && !sameOrigin(req)) return json(res, 403, { error: "cross-origin request rejected" });
			const match = routes.find((r) => r.method === req.method && r.regex.test(url.pathname));
			if (!match) return json(res, 404, { error: "no route" });
			if (role === "agent" && !match.agent) return json(res, 403, { error: "this action needs the human dashboard token" });
			const values = url.pathname.match(match.regex)?.slice(1) ?? [];
			const params = Object.fromEntries(match.keys.map((key, i) => [key, decodeURIComponent(values[i] ?? "")]));
			const body = ["POST", "PUT", "PATCH"].includes(req.method ?? "") ? await readBody(req) : {};
			const result = await match.handler({ req, res, url, params, body, role });
			if (result === null) return;
			if (Array.isArray(result)) return json(res, result[0], result[1]);
			json(res, 200, result);
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			const status = (failure as Error & { status?: number }).status;
			log(`error ${req.method} ${req.url}: ${failure.stack ?? failure.message}`);
			if (!res.headersSent) json(res, failure instanceof URIError ? 400 : (status ?? 500), { error: failure.message });
		}
	});

	function pruneSessions() {
		const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
		for (const session of store.all("sessions")) {
			if (!session.online && (session.lastSeen ?? 0) < cutoff) store.forgetSession(session.id);
		}
	}
	pruneSessions();
	const pruneTimer = setInterval(pruneSessions, 3600 * 1000);
	pruneTimer.unref?.();

	let prTimer: ReturnType<typeof setTimeout> | undefined;
	function schedulePrPoll(): void {
		clearTimeout(prTimer);
		prTimer = setTimeout(async () => {
			try {
				await pollPrs();
			} catch {}
			schedulePrPoll();
		}, Math.max(30, config.prPollSeconds ?? 90) * 1000);
		prTimer.unref?.();
	}

	function listen(): Promise<number> {
		return new Promise((resolveListen, reject) => {
			server.once("error", reject);
			server.listen(port, HOST, () => {
				const address = server.address();
				actualPort = typeof address === "object" && address ? address.port : port;
				log(`hub listening on ${actualPort} pid ${process.pid}`);
				schedulePrPoll();
				resolveListen(actualPort);
			});
		});
	}

	let closing = false;
	const tickTimer = setInterval(() => {
		const now = Date.now();
		for (const session of store.all("sessions")) {
			if (session.trust === "auto" && session.trustUntil && now >= session.trustUntil) {
				store.patch("sessions", session.id, { trust: "review", trustUntil: undefined });
				sendToSession(session.id, { type: "trust", mode: "review" });
				store.appendEvent(session.id, { kind: "trust", text: "auto-approve expired, back to review" });
			}
			const stallMs = (Number(config.stallMinutes) || 10) * 60_000;
			if (session.online && session.status === "working" && session.lastActivity && now - session.lastActivity > stallMs && !session.flags?.stalled) {
				store.patch("sessions", session.id, { flags: { ...(session.flags ?? {}), stalled: now } });
				addInbox({ kind: "stalled", sessionId: session.id, title: "Agent has gone quiet", body: `No activity for ${Math.round((now - session.lastActivity) / 60_000)} minutes while working.`, path: `#/agents/${session.id}` });
			}
		}
	}, 30_000);
	tickTimer.unref?.();

	function close(): Promise<void> {
		closing = true;
		clearInterval(tickTimer);
		if (heldTimer) clearTimeout(heldTimer);
		knowledge.close();
		clearTimeout(prTimer);
		clearInterval(pruneTimer);
		for (const timer of offlineTimers.values()) clearTimeout(timer);
		for (const child of runningTests.values()) child.kill();
		for (const slot of sandboxes.values()) slot.running?.controller.abort();
		for (const set of channels.values()) for (const res of set) res.end();
		for (const res of browsers) res.end();
		store.flush();
		server.closeAllConnections?.();
		return new Promise<void>((done) => server.close(() => done()));
	}

	return { listen, close, store, knowledge, token, humanToken, url: baseUrl, get port() {
		return actualPort;
	} };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
	const hub = createHub({ onShutdown: () => process.exit(0) });
	hub
		.listen()
		.then((port) => {
			writeFileSync(join(HUB_DIR, "hub.pid"), String(process.pid));
			console.log(`pi hub on http://${HOST}:${port}`);
		})
		.catch((error) => {
			console.error(error.code === "EADDRINUSE" ? "hub already running" : error.message);
			process.exit(error.code === "EADDRINUSE" ? 0 : 1);
		});
	const stop = () => hub.close().then(() => process.exit(0));
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}
