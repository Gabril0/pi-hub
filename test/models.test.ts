import assert from "node:assert/strict";
import { test } from "node:test";
import { listModels, modelKey, switchModel } from "../extension/models.ts";
import { taskUpdateText } from "../extension/task-text.ts";

const quick = { provider: "acme", id: "quick", name: "Quick" };
const deep = { provider: "acme", id: "deep", name: "Deep" };
const registry = { getAvailable: () => [quick, deep, quick] };

test("models are listed once each as provider/id", () => {
	assert.deepEqual(listModels(registry), [
		{ id: "acme/deep", name: "Deep" },
		{ id: "acme/quick", name: "Quick" },
	]);
	assert.deepEqual(listModels({ getAvailable: () => { throw new Error("no auth"); } }), []);
	assert.equal(modelKey(undefined), undefined);
});

test("switching only touches the model when it changes and is available", async () => {
	const picked: unknown[] = [];
	const setModel = async (model: unknown) => (picked.push(model), true);
	assert.deepEqual(await switchModel(registry, quick, "acme/quick", setModel), { status: "unchanged" });
	assert.deepEqual(await switchModel(registry, quick, "", setModel), { status: "unchanged" });
	assert.deepEqual(await switchModel(registry, quick, "acme/deep", setModel), { status: "switched" });
	assert.deepEqual(picked, [deep]);
	assert.deepEqual(await switchModel(registry, quick, "other/huge", setModel), { status: "failed", message: "other/huge is not available to this agent" });
	assert.deepEqual(await switchModel(registry, quick, "acme/deep", async () => false), { status: "failed", message: "acme/deep has no API key configured" });
});

test("finishing a task without recording knowledge nudges the agent", () => {
	assert.equal(taskUpdateText({ id: "t1", status: "doing" }, { added: 0, errors: [], recorded: 0 }), "t1 is now doing.");
	assert.match(taskUpdateText({ id: "t1", status: "done" }, { added: 0, errors: [], recorded: 0 }), /Nothing is on the knowledge graph for this task yet/);
	const recorded = taskUpdateText({ id: "t1", status: "done" }, { added: 2, errors: ["link a → b: could not find b in the graph"], recorded: 2 });
	assert.match(recorded, /Recorded 2 items on the knowledge graph/);
	assert.match(recorded, /Not recorded: link a → b/);
	assert.doesNotMatch(recorded, /Nothing is on the knowledge graph/);
});
