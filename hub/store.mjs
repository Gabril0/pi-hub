import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_FILE, ensureHubDir } from "./config.mjs";

export const COLLECTIONS = ["sessions", "reviews", "changesets", "inbox", "tasks", "testRuns", "prs", "results", "messages", "repos", "notes", "graphLinks"];

const LIMITS = {
	reviews: 300,
	changesets: 200,
	inbox: 500,
	testRuns: 200,
	results: 300,
	messages: 1000,
	notes: 3000,
	graphLinks: 1000,
};
const EVENTS_PER_SESSION = 400;
const REVIEWS_WITH_CONTENT = 80;
const SETTLED = new Set(["approved", "denied", "cancelled"]);
const BLOCKING_INBOX = new Set(["review", "question"]);
const BLOB_MIN = 2048;
export const HIDDEN = new Set(["messages"]);
const HEAVY = {
	reviews: { fields: ["oldContent", "finalContent"], lists: { revisions: ["content"] } },
	changesets: { fields: [], lists: { files: ["before", "after"] } },
	testRuns: { fields: ["outputTail", "tests"], lists: {} },
};

export function newId(prefix) {
	return `${prefix}_${randomUUID().slice(0, 8)}`;
}

function safeName(id) {
	return encodeURIComponent(id).replace(/\./g, "%2E");
}

function writeAtomic(file, text) {
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, text);
	renameSync(tmp, file);
}

function readJson(file, fallback) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
}

class Blobs {
	constructor(dir) {
		this.dir = dir;
		this.known = new Set();
		this.hashes = new Map();
		this.used = new Set();
		this.objects = new WeakMap();
	}

	put(value) {
		if (typeof value === "object" && this.objects.has(value)) {
			const cached = this.objects.get(value);
			this.used.add(cached.$blob);
			return cached;
		}
		const text = typeof value === "string" ? value : JSON.stringify(value);
		let hash = typeof value === "string" ? this.hashes.get(value) : undefined;
		if (!hash) {
			hash = createHash("sha1").update(text).digest("hex");
			if (typeof value === "string") this.hashes.set(value, hash);
		}
		this.used.add(hash);
		if (!this.known.has(hash)) {
			const file = join(this.dir, hash);
			if (!existsSync(file)) {
				mkdirSync(this.dir, { recursive: true });
				writeFileSync(file, text);
			}
			this.known.add(hash);
		}
		const ref = { $blob: hash, json: typeof value !== "string" };
		if (typeof value === "object") this.objects.set(value, ref);
		return ref;
	}

	get(ref) {
		try {
			const text = readFileSync(join(this.dir, ref.$blob), "utf8");
			this.known.add(ref.$blob);
			this.used.add(ref.$blob);
			return ref.json ? JSON.parse(text) : text;
		} catch {
			return undefined;
		}
	}

	collect(referenced) {
		if (!existsSync(this.dir)) return;
		for (const name of readdirSync(this.dir)) {
			if (referenced.has(name)) continue;
			rmSync(join(this.dir, name), { force: true });
			this.known.delete(name);
		}
		if (this.hashes.size > 20000) this.hashes.clear();
	}
}

function isRef(value) {
	return value && typeof value === "object" && typeof value.$blob === "string";
}

function heavy(value) {
	if (typeof value === "string") return value.length >= BLOB_MIN;
	if (Array.isArray(value)) return value.length > 20;
	return false;
}

function dehydrate(name, item, blobs) {
	const spec = HEAVY[name];
	if (!spec) return item;
	const out = { ...item };
	for (const field of spec.fields) if (heavy(out[field])) out[field] = blobs.put(out[field]);
	for (const [list, fields] of Object.entries(spec.lists)) {
		if (!Array.isArray(out[list])) continue;
		out[list] = out[list].map((entry) => {
			const copy = { ...entry };
			for (const field of fields) if (heavy(copy[field])) copy[field] = blobs.put(copy[field]);
			return copy;
		});
	}
	return out;
}

function hydrate(name, item, blobs) {
	const spec = HEAVY[name];
	if (!spec) return item;
	for (const field of spec.fields) if (isRef(item[field])) item[field] = blobs.get(item[field]);
	for (const [list, fields] of Object.entries(spec.lists)) {
		if (!Array.isArray(item[list])) continue;
		for (const entry of item[list]) for (const field of fields) if (isRef(entry[field])) entry[field] = blobs.get(entry[field]);
	}
	return item;
}

function sameValue(a, b) {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

export class Store {
	constructor(file = STATE_FILE) {
		this.file = file;
		this.dir = file ? `${file.replace(/\.json$/i, "")}.d` : undefined;
		this.blobs = this.dir ? new Blobs(join(this.dir, "blobs")) : undefined;
		this.listeners = new Set();
		this.data = Object.fromEntries(COLLECTIONS.map((name) => [name, new Map()]));
		this.events = new Map();
		this.baselines = new Map();
		this.saveTimer = null;
		this.dirty = new Set();
		this.dirtyBaselines = new Set();
		this.pendingEvents = new Map();
		this.eventLines = new Map();
		this.rewriteEvents = new Set();
		this.load();
	}

	load() {
		if (!this.file) return;
		if (existsSync(this.dir)) return this.loadDir();
		if (!existsSync(this.file)) return;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			for (const name of COLLECTIONS) {
				for (const item of raw[name] ?? []) this.data[name].set(item.id, item);
				this.dirty.add(name);
			}
			for (const [sessionId, events] of Object.entries(raw.events ?? {})) {
				this.events.set(sessionId, events);
				this.rewriteEvents.add(sessionId);
			}
			for (const [sessionId, files] of Object.entries(raw.baselines ?? {})) {
				this.baselines.set(sessionId, new Map(Object.entries(files)));
				this.dirtyBaselines.add(sessionId);
			}
			this.flush();
			renameSync(this.file, `${this.file}.migrated`);
		} catch (error) {
			console.error(`state load failed: ${error.message}`);
		}
	}

	loadDir() {
		try {
			for (const name of COLLECTIONS) {
				for (const item of readJson(join(this.dir, `${name}.json`), [])) this.data[name].set(item.id, hydrate(name, item, this.blobs));
			}
			const eventsDir = join(this.dir, "events");
			if (existsSync(eventsDir)) {
				for (const file of readdirSync(eventsDir)) {
					if (!file.endsWith(".jsonl")) continue;
					const sessionId = decodeURIComponent(file.slice(0, -6));
					const lines = readFileSync(join(eventsDir, file), "utf8").split("\n").filter(Boolean);
					const list = [];
					for (const line of lines) {
						try {
							list.push(JSON.parse(line));
						} catch {}
					}
					this.events.set(sessionId, list.slice(-EVENTS_PER_SESSION));
					this.eventLines.set(sessionId, lines.length);
				}
			}
			const baselinesDir = join(this.dir, "baselines");
			if (existsSync(baselinesDir)) {
				for (const file of readdirSync(baselinesDir)) {
					if (!file.endsWith(".json")) continue;
					const sessionId = decodeURIComponent(file.slice(0, -5));
					const files = new Map();
					for (const [absPath, ref] of Object.entries(readJson(join(baselinesDir, file), {}))) files.set(absPath, isRef(ref) ? this.blobs.get(ref) : ref);
					this.baselines.set(sessionId, files);
				}
			}
			this.collectBlobs();
		} catch (error) {
			console.error(`state load failed: ${error.message}`);
		}
	}

	collectBlobs() {
		const referenced = new Set();
		const walk = (value) => {
			if (!value || typeof value !== "object") return;
			if (isRef(value)) return referenced.add(value.$blob);
			for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child);
		};
		for (const name of Object.keys(HEAVY)) walk(readJson(join(this.dir, `${name}.json`), []));
		const baselinesDir = join(this.dir, "baselines");
		if (existsSync(baselinesDir)) for (const file of readdirSync(baselinesDir)) walk(readJson(join(baselinesDir, file), {}));
		this.blobs.collect(referenced);
	}

	snapshot() {
		const out = {};
		for (const name of COLLECTIONS) out[name] = [...this.data[name].values()];
		return out;
	}

	publicSnapshot() {
		const out = {};
		for (const name of COLLECTIONS) if (!HIDDEN.has(name)) out[name] = [...this.data[name].values()].map((item) => publicView(name, item));
		return out;
	}

	persist() {
		if (!this.file) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => this.flush(), 400);
	}

	flush() {
		if (!this.file) return;
		clearTimeout(this.saveTimer);
		ensureHubDir();
		mkdirSync(this.dir, { recursive: true });
		for (const name of this.dirty) {
			const items = [...this.data[name].values()].map((item) => dehydrate(name, item, this.blobs));
			writeAtomic(join(this.dir, `${name}.json`), JSON.stringify(items));
		}
		this.dirty.clear();
		const eventsDir = join(this.dir, "events");
		if (this.pendingEvents.size || this.rewriteEvents.size) mkdirSync(eventsDir, { recursive: true });
		for (const sessionId of this.rewriteEvents) {
			const list = this.events.get(sessionId);
			const file = join(eventsDir, `${safeName(sessionId)}.jsonl`);
			if (!list) {
				rmSync(file, { force: true });
				this.eventLines.delete(sessionId);
			} else {
				writeAtomic(file, list.map((event) => JSON.stringify(event)).join("\n") + (list.length ? "\n" : ""));
				this.eventLines.set(sessionId, list.length);
			}
			this.pendingEvents.delete(sessionId);
		}
		this.rewriteEvents.clear();
		for (const [sessionId, entries] of this.pendingEvents) {
			const lines = (this.eventLines.get(sessionId) ?? 0) + entries.length;
			const file = join(eventsDir, `${safeName(sessionId)}.jsonl`);
			if (lines > EVENTS_PER_SESSION * 2) {
				const list = this.events.get(sessionId) ?? [];
				writeAtomic(file, list.map((event) => JSON.stringify(event)).join("\n") + "\n");
				this.eventLines.set(sessionId, list.length);
			} else {
				appendFileSync(file, entries.map((event) => JSON.stringify(event)).join("\n") + "\n");
				this.eventLines.set(sessionId, lines);
			}
		}
		this.pendingEvents.clear();
		if (this.dirtyBaselines.size) mkdirSync(join(this.dir, "baselines"), { recursive: true });
		for (const sessionId of this.dirtyBaselines) {
			const file = join(this.dir, "baselines", `${safeName(sessionId)}.json`);
			const files = this.baselines.get(sessionId);
			if (!files) rmSync(file, { force: true });
			else writeAtomic(file, JSON.stringify(Object.fromEntries([...files].map(([absPath, content]) => [absPath, typeof content === "string" && content.length >= BLOB_MIN ? this.blobs.put(content) : content]))));
		}
		this.dirtyBaselines.clear();
	}

	subscribe(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(message) {
		for (const listener of this.listeners) listener(message);
	}

	all(name) {
		return [...this.data[name].values()];
	}

	get(name, id) {
		return this.data[name].get(id);
	}

	upsert(name, item) {
		const previous = this.data[name].get(item.id);
		const next = { ...previous, ...item, updatedAt: Date.now() };
		this.data[name].set(next.id, next);
		if (!previous || (name === "reviews" && SETTLED.has(item.status) && !SETTLED.has(previous.status))) this.trim(name);
		this.dirty.add(name);
		if (!previous) this.emit({ t: "upsert", coll: name, item: publicView(name, next) });
		else {
			const before = publicView(name, previous);
			const after = publicView(name, next);
			const fields = {};
			const unset = [];
			for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
				if (key === "id" || sameValue(before[key], after[key])) continue;
				if (after[key] === undefined) unset.push(key);
				else fields[key] = after[key];
			}
			fields.updatedAt = next.updatedAt;
			this.emit({ t: "patch", coll: name, id: next.id, fields, ...(unset.length ? { unset } : {}) });
		}
		this.persist();
		return next;
	}

	patch(name, id, fields) {
		if (!this.data[name].has(id)) return undefined;
		return this.upsert(name, { id, ...fields });
	}

	remove(name, id) {
		if (!this.data[name].delete(id)) return;
		this.dirty.add(name);
		this.emit({ t: "remove", coll: name, id });
		this.persist();
	}

	trim(name) {
		const limit = LIMITS[name];
		if (!limit) return;
		const map = this.data[name];
		if (name === "reviews") {
			const settled = [...map.values()].filter((r) => SETTLED.has(r.status)).sort((a, b) => b.createdAt - a.createdAt);
			for (const review of settled.slice(REVIEWS_WITH_CONTENT)) {
				if (review.revisions?.length && !review.contentDropped) {
					review.revisions = review.revisions.map(({ content, ...rest }) => rest);
					review.oldContent = undefined;
					review.contentDropped = true;
				}
			}
		}
		if (map.size <= limit) return;
		const removable = [...map.values()]
			.filter((item) => (name === "reviews" ? SETTLED.has(item.status) : name === "changesets" ? item.status !== "open" : item.status !== "running") && !(name === "inbox" && !item.resolved && BLOCKING_INBOX.has(item.kind)))
			.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
		for (const item of removable.slice(0, map.size - limit)) map.delete(item.id);
	}

	appendEvent(sessionId, event) {
		const list = this.events.get(sessionId) ?? [];
		const entry = { id: newId("ev"), at: Date.now(), ...event };
		list.push(entry);
		if (list.length > EVENTS_PER_SESSION) list.splice(0, list.length - EVENTS_PER_SESSION);
		this.events.set(sessionId, list);
		const pending = this.pendingEvents.get(sessionId) ?? [];
		pending.push(entry);
		this.pendingEvents.set(sessionId, pending);
		this.emit({ t: "event", sessionId, event: entry });
		this.persist();
		return entry;
	}

	sessionEvents(sessionId, limit = 200) {
		return (this.events.get(sessionId) ?? []).slice(-limit);
	}

	recordBaseline(sessionId, absPath, content) {
		const files = this.baselines.get(sessionId) ?? new Map();
		if (files.has(absPath)) return;
		files.set(absPath, content);
		this.baselines.set(sessionId, files);
		this.dirtyBaselines.add(sessionId);
		this.persist();
	}

	sessionBaselines(sessionId) {
		return this.baselines.get(sessionId) ?? new Map();
	}

	forgetSession(sessionId) {
		this.events.delete(sessionId);
		this.baselines.delete(sessionId);
		this.rewriteEvents.add(sessionId);
		this.pendingEvents.delete(sessionId);
		this.dirtyBaselines.add(sessionId);
		this.remove("sessions", sessionId);
	}
}

export function publicView(name, item) {
	if (name === "changesets") return { ...item, files: item.files?.map(({ before, after, ...rest }) => rest) };
	if (name === "testRuns") {
		if (item.status === "running") {
			const { tests, ...rest } = item;
			return { ...rest, detail: false };
		}
		const { tests, outputTail, ...rest } = item;
		return { ...rest, testCount: Array.isArray(tests) ? tests.length : 0, detail: false };
	}
	if (name !== "reviews") return item;
	return {
		...item,
		oldContent: undefined,
		finalContent: undefined,
		revisions: item.revisions?.map(({ content, ...rest }) => rest),
	};
}
