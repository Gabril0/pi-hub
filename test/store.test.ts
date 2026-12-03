import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store, publicView } from "../hub/store.ts";
import type { StoreMessage } from "../hub/types.ts";

function patchOf(message: StoreMessage | undefined): Extract<StoreMessage, { t: "patch" }> {
	assert.ok(message?.t === "patch");
	return message;
}

const big = (label: string): string => `${label}\n${"x".repeat(5000)}`;

test("state is saved per collection, large text goes to shared blobs, and it all loads back", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-store-"));
	const file = join(dir, "state.json");
	const store = new Store(file);
	store.upsert("reviews", { id: "r1", status: "pending", oldContent: big("old"), revisions: [{ n: 1, content: big("new"), at: 1 }], createdAt: 1 });
	store.upsert("reviews", { id: "r2", status: "pending", oldContent: big("old"), revisions: [{ n: 1, content: big("other"), at: 2 }], createdAt: 2 });
	store.upsert("testRuns", { id: "t1", status: "passed", tests: Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, status: "passed" })), outputTail: big("tail"), createdAt: 3 });
	store.appendEvent("s1", { kind: "tool", text: "one" });
	store.recordBaseline("s1", "/repo/a.ts", big("base"));
	store.flush();
	const stateDir = join(dir, "state.d");
	assert.ok(existsSync(join(stateDir, "reviews.json")));
	assert.ok(!existsSync(join(stateDir, "sessions.json")), "untouched collections are not written");
	const reviewsJson = readFileSync(join(stateDir, "reviews.json"), "utf8");
	assert.ok(reviewsJson.length < 1000, "review contents live in blobs");
	assert.equal(readdirSync(join(stateDir, "blobs")).length, 6, "the shared old content is stored once");
	const reopened = new Store(file);
	assert.equal(reopened.get("reviews", "r1")?.oldContent, big("old"));
	assert.equal(reopened.get("reviews", "r2")?.revisions[0]?.content, big("other"));
	assert.equal(reopened.get("testRuns", "t1")?.tests?.length, 40);
	assert.equal(reopened.sessionEvents("s1")[0]?.text, "one");
	assert.equal(reopened.sessionBaselines("s1").get("/repo/a.ts"), big("base"));
});

test("only changed collections are rewritten, events are appended, and unused blobs are cleaned up", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-store-"));
	const file = join(dir, "state.json");
	const store = new Store(file);
	store.upsert("reviews", { id: "r1", status: "pending", oldContent: big("first"), revisions: [], createdAt: 1 });
	store.upsert("inbox", { id: "i1", title: "hello", createdAt: 1 });
	store.flush();
	const stateDir = join(dir, "state.d");
	const before = statSync(join(stateDir, "reviews.json")).mtimeMs;
	store.patch("inbox", "i1", { resolved: true });
	for (let i = 0; i < 3; i++) store.appendEvent("s1", { kind: "tool", text: `e${i}` });
	store.flush();
	assert.equal(statSync(join(stateDir, "reviews.json")).mtimeMs, before);
	assert.equal(readFileSync(join(stateDir, "events", "s1.jsonl"), "utf8").trim().split("\n").length, 3);
	store.patch("reviews", "r1", { oldContent: big("second") });
	store.flush();
	assert.equal(readdirSync(join(stateDir, "blobs")).length, 2);
	new Store(file);
	assert.equal(readdirSync(join(stateDir, "blobs")).length, 1, "the replaced blob is collected on the next start");
	for (let i = 0; i < 900; i++) store.appendEvent("s1", { kind: "tool", text: `bulk${i}` });
	store.flush();
	const lines = readFileSync(join(stateDir, "events", "s1.jsonl"), "utf8").trim().split("\n");
	assert.ok(lines.length <= 800, "the event log is compacted");
	assert.equal(new Store(file).sessionEvents("s1", 400).at(-1)?.text, "bulk899");
});

test("an old single-file state is migrated to the new layout", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-store-"));
	const file = join(dir, "state.json");
	writeFileSync(file, JSON.stringify({ sessions: [{ id: "s1", name: "old" }], reviews: [{ id: "r1", status: "approved", oldContent: big("x"), revisions: [] }], events: { s1: [{ id: "e1", kind: "tool", text: "hi" }] }, baselines: { s1: { "/a": "b" } } }));
	const store = new Store(file);
	assert.equal(store.get("sessions", "s1")?.name, "old");
	assert.ok(existsSync(`${file}.migrated`));
	assert.ok(!existsSync(file));
	const reopened = new Store(file);
	assert.equal(reopened.get("reviews", "r1")?.oldContent, big("x"));
	assert.equal(reopened.sessionEvents("s1")[0]?.text, "hi");
	assert.equal(reopened.sessionBaselines("s1").get("/a"), "b");
});

test("updates are sent as patches with only the fields that changed, and heavy fields stay on the hub", () => {
	const store = new Store(null);
	const messages: StoreMessage[] = [];
	store.subscribe((message) => messages.push(message));
	store.upsert("sessions", { id: "s1", status: "idle", trustUntil: 5, usage: { cost: 1, input: 0, output: 0 } });
	store.patch("sessions", "s1", { status: "working", usage: { cost: 1, input: 0, output: 0 }, trustUntil: undefined });
	assert.equal(messages[0].t, "upsert");
	assert.equal(messages[1].t, "patch");
	assert.deepEqual(Object.keys(patchOf(messages[1]).fields).sort(), ["status", "updatedAt"]);
	assert.deepEqual(patchOf(messages[1]).unset, ["trustUntil"]);
	store.upsert("testRuns", { id: "t1", status: "running", outputTail: "live", tests: [] });
	store.patch("testRuns", "t1", { status: "passed", tests: [{ name: "a", status: "passed" }] });
	const finished = patchOf(messages.at(-1));
	assert.equal(finished.fields.testCount, 1);
	assert.deepEqual(finished.unset, ["outputTail"]);
	assert.equal(publicView("testRuns", { id: "t", status: "passed", tests: [{ name: "a", status: "passed" }, { name: "b", status: "passed" }], outputTail: "x" }).tests, undefined);
	assert.equal(publicView("reviews", { id: "r", oldContent: "a", finalContent: "b", revisions: [{ content: "c", n: 1, at: 1 }] }).revisions?.[0]?.content, undefined);
});
