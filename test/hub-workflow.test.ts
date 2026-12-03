import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { PromptNote } from "../hub/knowledge.ts";
import type { Collections, Note, Review, Task, TestRun } from "../hub/types.ts";

type Hub = ReturnType<typeof import("../hub/server.ts").createHub>;
type Truthy<T> = Exclude<T, null | undefined | false | 0 | "">;

interface ChannelMessage {
	type?: string;
	text?: string;
	[key: string]: unknown;
}

interface TaskWork {
	reviews: Review[];
	testRuns: TestRun[];
}

const hubDir = mkdtempSync(join(tmpdir(), "pi-hub-workflow-"));
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_SILENT = "1";
const { createHub } = await import("../hub/server.ts");

let hub!: Hub;
let port!: number;
const listeners: AbortController[] = [];

function stored<K extends keyof Collections>(collection: K, id: string): Collections[K] {
	const item = hub.store.get(collection, id);
	assert.ok(item, `${collection} ${id}`);
	return item;
}

before(async () => {
	hub = createHub({ port: 0, stateFile: join(hubDir, "state.json"), silent: true, discover: () => [] });
	port = await hub.listen();
});

after(async () => {
	for (const controller of listeners) controller.abort();
	await hub.close();
});

const call = async <T = Record<string, unknown>>(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-hub-token": token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
	return { status: res.status, body: (await res.json()) as T };
};
const human = <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => call<T>(hub.humanToken, method, path, body);
const agent = <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => call<T>(hub.token, method, path, body);
const waitFor = async <T>(check: () => T, label: string, timeout = 20000): Promise<Truthy<T>> => {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		const value = check();
		if (value) return value as Truthy<T>;
		await new Promise((r) => setTimeout(r, 40));
	}
	throw new Error(`timed out waiting for ${label}`);
};

async function channel(sessionId: string): Promise<{ received: ChannelMessage[]; next: (type: string) => Promise<ChannelMessage> }> {
	const received: ChannelMessage[] = [];
	const controller = new AbortController();
	listeners.push(controller);
	const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/channel`, { headers: { "x-hub-token": hub.token }, signal: controller.signal });
	void (async () => {
		const decoder = new TextDecoder();
		const reader = res.body?.getReader();
		while (reader) {
			const { done, value } = await reader.read();
			if (done) break;
			for (const line of decoder.decode(value).split("\n")) if (line.startsWith("data:")) received.push(JSON.parse(line.slice(5)) as ChannelMessage);
		}
	})().catch(() => {});
	return {
		received,
		next: (type: string) => waitFor(() => {
			const index = received.findIndex((message) => message.type === type);
			return index >= 0 ? received.splice(index, 1)[0] : undefined;
		}, `${type} on ${sessionId}`, 3000),
	};
}

function gitRepo() {
	const repo = mkdtempSync(join(tmpdir(), "pi-hub-wf-repo-"));
	for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]]) execFileSync("git", args, { cwd: repo });
	writeFileSync(join(repo, "math.mjs"), "export const add = (a, b) => a + b;\n");
	writeFileSync(join(repo, "math.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "./math.mjs";\ntest("adds", () => assert.equal(add(1, 2), 3));\n');
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
	return repo;
}

const tapPass = "TAP version 13\nok 1 - adds\n# tests 1\n# pass 1\n# fail 0\n";
const tapFail = "TAP version 13\nnot ok 1 - adds\n# tests 1\n# pass 0\n# fail 1\n";

test("a task is the thread: work is tagged, agents are limited, and done needs passing tests", async () => {
	const repo = gitRepo();
	await agent("POST", "/api/sessions/register", { id: "t1", name: "worker", cwd: repo, repoRoot: repo, isGitRepo: true });
	await agent("POST", "/api/sessions/register", { id: "t2", name: "other", cwd: repo, repoRoot: repo, isGitRepo: true });
	const { body: created } = await human<{ task: Task }>("POST", "/api/tasks", { title: "Fix adding", status: "todo" });
	const id = created.task.id;
	assert.equal((await agent("PATCH", `/api/tasks/${id}`, { sessionId: "t1", owner: "t1", status: "doing" })).status, 200);
	assert.equal((await agent("PATCH", `/api/tasks/${id}`, { sessionId: "t1", title: "renamed" })).status, 403);
	assert.equal((await agent("PATCH", `/api/tasks/${id}`, { sessionId: "t2", status: "done" })).status, 403);
	assert.equal((await agent("PATCH", `/api/tasks/${id}`, { sessionId: "t2", owner: "t1" })).status, 403);
	const { body: review } = await agent<Review>("POST", "/api/reviews", { sessionId: "t1", tool: "write", path: "notes.md", absPath: join(repo, "notes.md"), isNew: true, oldContent: "", newContent: "hello\n" });
	assert.equal(stored("reviews", review.id).taskId, id);
	await agent("POST", "/api/tests/ingest", { sessionId: "t1", cwd: repo, command: "node --test", output: tapFail, exitCode: 1 });
	const failing = await agent<{ error: string }>("PATCH", `/api/tasks/${id}`, { sessionId: "t1", status: "done" });
	assert.equal(failing.status, 409);
	assert.match(failing.body.error, /not done yet: the latest test run/);
	await agent("POST", "/api/tests/ingest", { sessionId: "t1", cwd: repo, command: "node --test", output: tapPass, exitCode: 0 });
	assert.equal((await agent<{ task: Task }>("PATCH", `/api/tasks/${id}`, { sessionId: "t1", status: "done" })).body.task.status, "done");
	await agent("POST", "/api/sessions/t1/events", { events: [{ kind: "summary", text: "Fixed adding" }] });
	const { body: work } = await human<TaskWork>("GET", `/api/tasks/${id}/work`);
	assert.deepEqual(work.reviews.map((r) => r.id), [review.id]);
	assert.equal(work.testRuns.length, 2);
	const { body: second } = await human<{ task: Task }>("POST", "/api/tasks", { title: "Docs", status: "doing", owner: "t2" });
	const waiting = await agent<{ task: Task }>("PATCH", `/api/tasks/${second.task.id}`, { sessionId: "t2", status: "done" });
	assert.equal(waiting.body.task.status, "review");
	assert.equal((await human<{ task: Task }>("PATCH", `/api/tasks/${second.task.id}`, { status: "done" })).body.task.waitingFor, undefined);
	await human("POST", `/api/reviews/${review.id}/decision`, { decision: "deny" });
});

test("two agents on one file: the second waits for the first to be decided", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-lock-"));
	await agent("POST", "/api/sessions/register", { id: "l1", cwd: dir });
	await agent("POST", "/api/sessions/register", { id: "l2", cwd: dir });
	const file = join(dir, "shared.ts");
	const { body: first } = await agent<Review>("POST", "/api/reviews", { sessionId: "l1", tool: "write", path: "shared.ts", absPath: file, isNew: true, oldContent: "", newContent: "a\n" });
	const { body: second } = await agent<Review>("POST", "/api/reviews", { sessionId: "l2", tool: "write", path: "shared.ts", absPath: file, isNew: true, oldContent: "", newContent: "b\n" });
	assert.equal(stored("reviews", second.id).lockedBy, first.id);
	assert.match(stored("reviews", second.id).risk?.reasons.join(" ") ?? "", /waits for another agent/);
	const blocked = await human("POST", `/api/reviews/${second.id}/decision`, { decision: "approve" });
	assert.equal(blocked.status, 409);
	await human("POST", `/api/reviews/${first.id}/decision`, { decision: "approve" });
	assert.equal(stored("reviews", second.id).lockedBy, undefined);
	assert.equal((await human("POST", `/api/reviews/${second.id}/decision`, { decision: "approve" })).status, 200);
});

test("reviews get tested in a sandbox, safe ones can be approved together, and history sets the buffer depth", async () => {
	const repo = gitRepo();
	await agent("POST", "/api/sessions/register", { id: "e1", cwd: repo, repoRoot: repo, isGitRepo: true });
	const link = await channel("e1");
	assert.deepEqual(await link.next("lookahead"), { type: "lookahead", depth: 2 });
	await agent("POST", "/api/tests/ingest", { sessionId: "e1", cwd: repo, command: "node --test math.test.mjs", output: tapPass, exitCode: 0 });
	const propose = async (content: string): Promise<string> => (await agent<Review>("POST", "/api/reviews", { sessionId: "e1", tool: "write", path: "math.mjs", absPath: join(repo, "math.mjs"), oldContent: "export const add = (a, b) => a + b;\n", newContent: content })).body.id;
	const bad = await propose("export const add = (a, b) => a - b;\n");
	const evidence = await waitFor(() => ["passed", "failed", "error"].includes(hub.store.get("reviews", bad)?.evidence?.status ?? "") && stored("reviews", bad).evidence, "bad evidence");
	assert.equal(evidence.status, "failed", JSON.stringify(evidence));
	assert.equal(stored("reviews", bad).risk?.level, "high");
	assert.equal(stored("testRuns", evidence.testRunId ?? "").source, "sandbox");
	assert.equal(hub.store.all("inbox").some((item) => item.kind === "test_fail" && item.refId === evidence.testRunId), false);
	await human("POST", `/api/reviews/${bad}/decision`, { decision: "deny" });
	const good = await propose("export const add = (a, b) => b + a;\n");
	await waitFor(() => hub.store.get("reviews", good)?.evidence?.status === "passed", "good evidence");
	assert.equal(stored("reviews", good).risk?.level, "low");
	const { body: safe } = await human<{ approved: Review[] }>("POST", "/api/reviews/approve-safe");
	assert.deepEqual(safe.approved.map((r) => r.id), [good]);
	for (let i = 0; i < 4; i++) {
		const id = await propose(`export const add = (a, b) => a + b + ${i} - ${i};\n`);
		await human("POST", `/api/reviews/${id}/decision`, { decision: "deny" });
	}
	assert.deepEqual(link.received.filter((m) => m.type === "lookahead").at(-1), { type: "lookahead", depth: 1 });
	assert.equal(stored("sessions", "e1").bufferDepth, 1);
});

test("stuck loops, budgets, timed trust and the digest feed the 'needs you' inbox", async () => {
	await human("PUT", "/api/config", { budget: { perRun: 0.5, stop: true }, notifications: { digest: true } });
	await agent("POST", "/api/sessions/register", { id: "s1", cwd: tmpdir(), model: "acme/quick" });
	const link = await channel("s1");
	const error = { kind: "tool_end", toolName: "bash", isError: true, summary: "npm ERR! missing script: lint" };
	await agent("POST", "/api/sessions/s1/events", { events: [{ kind: "agent_start", prompt: "lint" }, error, error, error, { kind: "usage", cost: 0.3, model: "acme/quick" }, { kind: "usage", cost: 0.4, model: "acme/deep" }] });
	const inbox = hub.store.all("inbox").filter((item) => item.sessionId === "s1");
	assert.deepEqual(inbox.filter((i) => ["stuck", "budget"].includes(i.kind)).map((i) => [i.kind, i.priority]), [["stuck", "now"], ["budget", "now"]]);
	await link.next("abort");
	assert.deepEqual(Object.keys(stored("sessions", "s1").usageByModel ?? {}).sort(), ["acme/deep", "acme/quick"]);
	await agent("POST", "/api/sessions/s1/events", { events: [{ kind: "agent_end", text: "done" }] });
	assert.equal(hub.store.all("inbox").find((i) => i.sessionId === "s1" && i.kind === "done")?.priority, "fyi");
	await human("POST", "/api/sessions/s1/trust", { mode: "auto", minutes: 30 });
	assert.ok((stored("sessions", "s1").trustUntil ?? 0) > Date.now());
	hub.store.patch("sessions", "s1", { trustUntil: Date.now() - 1 });
	const { body: review } = await agent<Review>("POST", "/api/reviews", { sessionId: "s1", tool: "write", path: "x.txt", absPath: join(tmpdir(), "x.txt"), isNew: true, oldContent: "", newContent: "x\n" });
	assert.equal(review.status, "pending");
	await human("PUT", "/api/config", { budget: { perRun: 0, stop: false }, notifications: { digest: false } });
});

test("approved diagrams land on the graph, changed files flag old notes, and briefs focus on the work", async () => {
	const repo = gitRepo();
	await human("POST", "/api/knowledge/repos", { path: repo });
	await waitFor(() => hub.store.all("repos").find((r) => r.root && r.status === "ready" && r.name === repo.split(/[\\/]/).pop()), "scan");
	await agent("POST", "/api/sessions/register", { id: "k1", name: "k", cwd: repo, repoRoot: repo, isGitRepo: true });
	const old = (await agent<{ note: Note }>("POST", "/api/knowledge/notes", { sessionId: "k1", target: "math.mjs", text: "add is commutative" })).body.note;
	const loose = await agent("POST", "/api/knowledge/notes", { sessionId: "k1", target: "math.test.mjs", text: "the only test" });
	assert.equal(loose.status, 200);
	writeFileSync(join(repo, "README.txt"), "read me\n");
	const unscanned = await agent("POST", "/api/knowledge/notes", { sessionId: "k1", target: "README.txt", text: "plain text works too" });
	assert.equal(unscanned.status, 200, JSON.stringify(unscanned.body));
	await new Promise((r) => setTimeout(r, 2100));
	const { body: review } = await agent<Review>("POST", "/api/reviews", { sessionId: "k1", tool: "write", path: "math.mjs", absPath: join(repo, "math.mjs"), oldContent: "export const add = (a, b) => a + b;\n", newContent: "export const add = (a, b) => b + a;\n" });
	await agent("POST", `/api/reviews/${review.id}/diagram`, { title: "Adding flips its operands", summary: "Same result.", mermaid: "flowchart LR\n  a --> b" });
	await human("POST", `/api/reviews/${review.id}/decision`, { decision: "approve" });
	await agent("POST", `/api/reviews/${review.id}/applied`, { ok: true });
	const diagram = hub.store.all("notes").find((note) => note.reviewId === review.id);
	assert.ok(diagram);
	assert.equal(diagram.diagram, "flowchart LR\n  a --> b");
	assert.equal(diagram.stale, undefined);
	assert.equal(stored("notes", old.id).stale?.reviewId, review.id);
	const { body: brief } = await agent<{ notes: PromptNote[]; contracts: string[] }>("GET", `/api/knowledge/brief?path=${encodeURIComponent(repo)}&session=k1`);
	assert.equal(brief.notes.find((n) => n.id === old.id)?.stale, true);
	assert.ok(Array.isArray(brief.contracts));
	const { body: context } = await agent<{ text: string }>("GET", "/api/knowledge/context?session=k1&target=math.mjs");
	assert.match(context.text, /may be outdated/);
	assert.equal((await agent("POST", `/api/knowledge/notes/${old.id}/confirm`)).status, 200);
	assert.equal(stored("notes", old.id).stale, undefined);
});

test("sent-back changesets reach the agent and turn changesets run the tests", async () => {
	const repo = gitRepo();
	await agent("POST", "/api/sessions/register", { id: "c1", cwd: repo, repoRoot: repo, isGitRepo: true });
	const link = await channel("c1");
	await agent("POST", "/api/tests/ingest", { sessionId: "c1", cwd: repo, command: "node --test math.test.mjs", output: tapPass, exitCode: 0 });
	const { body } = await agent<{ id: string }>("POST", "/api/changesets", { sessionId: "c1", kind: "turn", root: repo, title: "turn", files: [{ path: "math.mjs", before: "a", after: "b" }] });
	const changeset = stored("changesets", body.id);
	assert.ok(changeset.evidence?.testRunId);
	await waitFor(() => hub.store.get("testRuns", changeset.evidence?.testRunId)?.status === "passed", "changeset tests");
	assert.equal((await human("POST", `/api/changesets/${body.id}/feedback`, {})).status, 400);
	await human("POST", `/api/changesets/${body.id}/feedback`, { text: "split this into two functions", lineComments: [{ path: "math.mjs", line: 1, text: "name it sum" }] });
	const sent = await link.next("user_message");
	assert.match(sent.text ?? "", /split this into two functions/);
	assert.match(sent.text ?? "", /math\.mjs:1: name it sum/);
});

test("only an agent's newest change is tested, and its result covers the older ones in the same run", async () => {
	const repo = gitRepo();
	await agent("POST", "/api/sessions/register", { id: "n1", cwd: repo, repoRoot: repo, isGitRepo: true });
	await channel("n1");
	await agent("POST", "/api/tests/ingest", { sessionId: "n1", cwd: repo, command: "node --test math.test.mjs", output: tapPass, exitCode: 0 });
	const propose = async (path: string, content: string): Promise<string> => (await agent<Review>("POST", "/api/reviews", { sessionId: "n1", tool: "write", path, absPath: join(repo, path), oldContent: "", newContent: content, isNew: path !== "math.mjs" })).body.id;
	const first = await propose("notes.txt", "first\n");
	const second = await propose("math.mjs", "export const add = (a, b) => b + a;\n");
	assert.equal(stored("reviews", first).evidence?.status, "covered");
	assert.equal(stored("reviews", first).evidence?.coveredBy, second);
	await waitFor(() => hub.store.get("reviews", second)?.evidence?.status === "passed", "newest evidence");
	const older = await waitFor(() => hub.store.get("reviews", first)?.evidence?.status === "passed" && stored("reviews", first).evidence, "older covered evidence");
	assert.equal(older.coveredBy, second);
	assert.equal(hub.store.all("testRuns").filter((run) => run.source === "sandbox" && run.sessionId === "n1").length, 1);
	await human("POST", `/api/reviews/${second}/decision`, { decision: "deny" });
	await human("POST", `/api/reviews/${first}/decision`, { decision: "deny" });
});
