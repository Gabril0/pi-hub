import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInSandbox } from "../hub/sandbox.mjs";
import { approvalStats, bufferDepth, doneGate, earnsTrust, needsYou, rankNotes, repeatedFailure, reviewRisk, sandboxOverlay, trustActive } from "../hub/workflow.mjs";

const review = (fields) => ({ path: "src/a.ts", oldContent: "a\n", stats: { added: 2, removed: 1 }, revisions: [{ content: "b\n" }], ...fields });
const decided = (status, n, extra = {}) => Array.from({ length: n }, (_, i) => ({ sessionId: "s1", status, decidedAt: i, ...extra }));

test("risk rises with failing tests, conflicts, new connections and size, and falls for quiet files", () => {
	assert.equal(reviewRisk(review({})).level, "low");
	assert.equal(reviewRisk(review({ evidence: { status: "failed" } })).level, "high");
	assert.equal(reviewRisk(review({ conflicts: [{ name: "web" }] })).level, "medium");
	const wired = review({ oldContent: "", revisions: [{ content: 'export function run() {\n\tfetch("/orders", { method: "POST" });\n\tbus.publish("orders.placed");\n\tconst a = 1;\n\tconst b = 2;\n\treturn a + b;\n}\n' }], stats: { added: 7, removed: 0 } });
	assert.match(reviewRisk(wired).reasons.join(" "), /connection/);
	assert.equal(reviewRisk(review({ path: "docs/guide.md", stats: { added: 60, removed: 0 } })).level, "low");
	assert.equal(reviewRisk(review({ stats: { added: 200, removed: 10 } })).level, "medium");
});

test("approval history sets how far ahead an agent buffers and whether it earns trust", () => {
	const steady = approvalStats([...decided("approved", 9), ...decided("denied", 0)], "s1");
	assert.equal(bufferDepth(steady), 3);
	assert.equal(bufferDepth(approvalStats([...decided("approved", 3), ...decided("denied", 2)], "s1")), 1);
	assert.equal(bufferDepth(approvalStats(decided("approved", 2), "s1")), 2);
	assert.equal(bufferDepth(steady, false), 1);
	assert.equal(bufferDepth(approvalStats([...decided("approved", 3), ...decided("denied", 2)], "s1"), true, false), 2);
	assert.equal(approvalStats([...decided("approved", 3, { auto: "rule" })], "s1").decided, 0);
	assert.equal(earnsTrust(review({ evidence: { status: "passed" } }), steady), true);
	assert.equal(earnsTrust(review({ evidence: { status: "failed" } }), steady), false);
	assert.equal(earnsTrust(review({ evidence: { status: "passed" } }), approvalStats(decided("approved", 3), "s1")), false);
	assert.equal(earnsTrust(review({ evidence: { status: "passed" }, stats: { added: 30, removed: 0 } }), steady), false);
	assert.equal(earnsTrust(review({ evidence: { status: "passed" } }), steady, { enabled: false }), false);
	assert.equal(trustActive({ trust: "auto", trustUntil: 10 }, 5), true);
	assert.equal(trustActive({ trust: "auto", trustUntil: 10 }, 11), false);
	assert.equal(trustActive({ trust: "auto" }, 11), true);
});

test("a task closes only with passing tests, and waits for you without any", () => {
	assert.deepEqual(doneGate([]), { status: "review", reason: "no test run was recorded for this task" });
	assert.match(doneGate([{ status: "failed", command: "npm test", summary: { failed: 2 }, createdAt: 2 }, { status: "passed", createdAt: 1 }]).reject, /npm test\) is failed with 2 failing/);
	assert.deepEqual(doneGate([{ status: "passed", createdAt: 2 }, { status: "failed", createdAt: 3, source: "sandbox" }]), { status: "done" });
});

test("stuck agents, inbox priority, note ranking and the sandbox overlay", () => {
	const error = { toolName: "bash", text: "npm ERR! missing script" };
	assert.deepEqual(repeatedFailure([error, error, error]), error);
	assert.equal(repeatedFailure([error, { ...error, text: "other" }, error]), undefined);
	assert.equal(needsYou("review"), true);
	assert.equal(needsYou("done"), false);
	const notes = [{ where: "README.md", text: "old" }, { where: "src/events.rs", text: "touched" }, { where: "src/a.rs", text: "yours", fromUser: true }, { where: "src/b.rs", stale: true, text: "stale" }];
	assert.deepEqual(rankNotes(notes, { files: ["/repo/src/events.rs"] }).map((n) => n.text), ["touched", "yours", "old", "stale"]);
	const chain = [
		{ id: "1", sessionId: "s1", status: "pending", createdAt: 1, absPath: "/r/a", revisions: [{ content: "a1" }, { content: "a2" }] },
		{ id: "2", sessionId: "s1", status: "buffered", createdAt: 2, absPath: "/r/b", revisions: [{ content: "b1" }] },
		{ id: "3", sessionId: "s2", status: "pending", createdAt: 1, absPath: "/r/c", revisions: [{ content: "c1" }] },
	];
	assert.deepEqual(sandboxOverlay(chain, chain[1]), [{ absPath: "/r/a", content: "a2" }, { absPath: "/r/b", content: "b1" }]);
	assert.deepEqual(sandboxOverlay(chain, chain[0]), [{ absPath: "/r/a", content: "a2" }]);
});

test("the sandbox runs tests against a proposed change without touching the repository", async () => {
	const repo = mkdtempSync(join(tmpdir(), "pi-hub-sandbox-repo-"));
	for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]]) execFileSync("git", args, { cwd: repo });
	writeFileSync(join(repo, "math.mjs"), "export const add = (a, b) => a + b;\n");
	writeFileSync(join(repo, "math.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "./math.mjs";\nimport { label } from "./node_modules/dep/index.mjs";\ntest("adds", () => assert.equal(add(1, 2), 3));\ntest("dep", () => assert.equal(label, "dep"));\n');
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(repo, "node_modules", "dep", "index.mjs"), 'export const label = "dep";\n');
	execFileSync("git", ["add", "."], { cwd: repo });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
	writeFileSync(join(repo, "extra.txt"), "uncommitted\n");
	const command = "node --test math.test.mjs";
	const good = await runInSandbox({ repoRoot: repo, command, files: [{ absPath: join(repo, "math.mjs"), content: "export const add = (a, b) => b + a;\n" }] });
	assert.equal(good.exitCode, 0, good.output);
	const bad = await runInSandbox({ repoRoot: repo, command, files: [{ absPath: join(repo, "math.mjs"), content: "export const add = (a, b) => a - b;\n" }] });
	assert.notEqual(bad.exitCode, 0, bad.output.slice(-1500));
	assert.match(bad.output, /adds/);
	assert.equal(readFileSync(join(repo, "math.mjs"), "utf8"), "export const add = (a, b) => a + b;\n");
	assert.ok(existsSync(join(repo, "node_modules", "dep", "index.mjs")), "dependencies survive the cleanup");
	assert.equal(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n").length, 1);
	const slow = await runInSandbox({ repoRoot: repo, command: 'node -e "setTimeout(() => {}, 20000)"', timeoutMs: 500 });
	assert.equal(slow.timedOut, true);
});
