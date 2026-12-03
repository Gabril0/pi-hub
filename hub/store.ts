import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_FILE, ensureHubDir } from "./config.ts";
import type { CollectionName, Collections, SessionEvent, StoreMessage } from "./types.ts";

export const COLLECTIONS: CollectionName[] = ["sessions", "reviews", "changesets", "inbox", "tasks", "testRuns", "prs", "results", "messages", "repos", "notes", "graphLinks"];

const LIMITS: Partial<Record<CollectionName, number>> = {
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
export const HIDDEN = new Set<string>(["messages"]);

interface HeavySpec {
	fields: string[];
	lists: Record<string, string[]>;
}

const HEAVY: Partial<Record<CollectionName, HeavySpec>> = {
	reviews: { fields: ["oldContent", "finalContent"], lists: { revisions: ["content"] } },
	changesets: { fields: [], lists: { files: ["before", "after"] } },
	testRuns: { fields: ["outputTail", "tests"], lists: {} },
};

type Item<K extends CollectionName> = Collections[K];
type Bag = Record<string, unknown>;
type DataMaps = { [K in CollectionName]: Map<string, Item<K>> };
type Listener = (message: StoreMessage) => void;

interface BlobRef {
	$blob: string;
	json: boolean;
}

export function newId(prefix: string): string {
	return `${prefix}_${randomUUID().slice(0, 8)}`;
}

function safeName(id: string): string {
	return encodeURIComponent(id).replace(/\./g, "%2E");
}

function writeAtomic(file: string, text: string): void {
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, text);
	renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

function isRef(value: unknown): value is BlobRef {
	return typeof value === "object" && value !== null && typeof (value as Partial<BlobRef>).$blob === "string";
}

function heavy(value: unknown): value is string | unknown[] {
	if (typeof value === "string") return value.length >= BLOB_MIN;
	if (Array.isArray(value)) return value.length > 20;
	return false;
}

class Blobs {
	readonly dir: string;
	private readonly known = new Set<string>();
	private readonly hashes = new Map<string, string>();
	private readonly objects = new WeakMap<object, BlobRef>();

	constructor(dir: string) {
		this.dir = dir;
	}

	put(value: string | unknown[]): BlobRef {
		if (typeof value === "object") {
			const cached = this.objects.get(value);
			if (cached) return cached;
		}
		const text = typeof value === "string" ? value : JSON.stringify(value);
		let hash = typeof value === "string" ? this.hashes.get(value) : undefined;
		if (!hash) {
			hash = createHash("sha1").update(text).digest("hex");
			if (typeof value === "string") this.hashes.set(value, hash);
		}
		if (!this.known.has(hash)) {
			const file = join(this.dir, hash);
			if (!existsSync(file)) {
				mkdirSync(this.dir, { recursive: true });
				writeFileSync(file, text);
			}
			this.known.add(hash);
		}
		const ref: BlobRef = { $blob: hash, json: typeof value !== "string" };
		if (typeof value === "object") this.objects.set(value, ref);
		return ref;
	}

	get(ref: BlobRef): unknown {
		try {
			const text = readFileSync(join(this.dir, ref.$blob), "utf8");
			this.known.add(ref.$blob);
			return ref.json ? (JSON.parse(text) as unknown) : text;
		} catch {
			return undefined;
		}
	}

	collect(referenced: Set<string>): void {
		if (!existsSync(this.dir)) return;
		for (const name of readdirSync(this.dir)) {
			if (referenced.has(name)) continue;
			rmSync(join(this.dir, name), { force: true });
			this.known.delete(name);
		}
		if (this.hashes.size > 20000) this.hashes.clear();
	}
}

function dehydrate(name: CollectionName, item: Bag, blobs: Blobs): Bag {
	const spec = HEAVY[name];
	if (!spec) return item;
	const out: Bag = { ...item };
	for (const field of spec.fields) {
		const value = out[field];
		if (heavy(value)) out[field] = blobs.put(value);
	}
	for (const [list, fields] of Object.entries(spec.lists)) {
		const entries = out[list];
		if (!Array.isArray(entries)) continue;
		out[list] = entries.map((entry: Bag) => {
			const copy: Bag = { ...entry };
			for (const field of fields) {
				const value = copy[field];
				if (heavy(value)) copy[field] = blobs.put(value);
			}
			return copy;
		});
	}
	return out;
}

function hydrate(name: CollectionName, item: Bag, blobs: Blobs): Bag {
	const spec = HEAVY[name];
	if (!spec) return item;
	for (const field of spec.fields) {
		const value = item[field];
		if (isRef(value)) item[field] = blobs.get(value);
	}
	for (const [list, fields] of Object.entries(spec.lists)) {
		const entries = item[list];
		if (!Array.isArray(entries)) continue;
		for (const entry of entries as Bag[]) {
			for (const field of fields) {
				const value = entry[field];
				if (isRef(value)) entry[field] = blobs.get(value);
			}
		}
	}
	return item;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

function bagOf(item: object): Bag {
	return item as Bag;
}

function emptyMaps(): DataMaps {
	return {
		sessions: new Map(),
		reviews: new Map(),
		changesets: new Map(),
		inbox: new Map(),
		tasks: new Map(),
		testRuns: new Map(),
		prs: new Map(),
		results: new Map(),
		messages: new Map(),
		repos: new Map(),
		notes: new Map(),
		graphLinks: new Map(),
	};
}

export class Store {
	readonly file: string | null | undefined;
	readonly dir: string | undefined;
	private readonly blobs: Blobs | undefined;
	private readonly listeners = new Set<Listener>();
	readonly data: DataMaps = emptyMaps();
	private readonly events = new Map<string, SessionEvent[]>();
	private readonly baselines = new Map<string, Map<string, string | null>>();
	private saveTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly dirty = new Set<CollectionName>();
	private readonly dirtyBaselines = new Set<string>();
	private readonly pendingEvents = new Map<string, SessionEvent[]>();
	private readonly eventLines = new Map<string, number>();
	private readonly rewriteEvents = new Set<string>();

	constructor(file: string | null | undefined = STATE_FILE) {
		this.file = file;
		this.dir = file ? `${file.replace(/\.json$/i, "")}.d` : undefined;
		this.blobs = this.dir ? new Blobs(join(this.dir, "blobs")) : undefined;
		this.load();
	}

	private map<K extends CollectionName>(name: K): Map<string, Item<K>> {
		return this.data[name];
	}

	private load(): void {
		if (!this.file || !this.dir) return;
		if (existsSync(this.dir)) return this.loadDir();
		if (!existsSync(this.file)) return;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Record<CollectionName, Bag[]>> & { events?: Record<string, SessionEvent[]>; baselines?: Record<string, Record<string, string | null>> };
			for (const name of COLLECTIONS) {
				const target = this.map(name) as Map<string, unknown>;
				for (const item of raw[name] ?? []) target.set(String(item.id), item);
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
			console.error(`state load failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private loadDir(): void {
		const dir = this.dir;
		const blobs = this.blobs;
		if (!dir || !blobs) return;
		try {
			for (const name of COLLECTIONS) {
				const target = this.map(name) as Map<string, unknown>;
				for (const item of readJson<Bag[]>(join(dir, `${name}.json`), [])) target.set(String(item.id), hydrate(name, item, blobs));
			}
			const eventsDir = join(dir, "events");
			if (existsSync(eventsDir)) {
				for (const file of readdirSync(eventsDir)) {
					if (!file.endsWith(".jsonl")) continue;
					const sessionId = decodeURIComponent(file.slice(0, -6));
					const lines = readFileSync(join(eventsDir, file), "utf8").split("\n").filter(Boolean);
					const list: SessionEvent[] = [];
					for (const line of lines) {
						try {
							list.push(JSON.parse(line) as SessionEvent);
						} catch {}
					}
					this.events.set(sessionId, list.slice(-EVENTS_PER_SESSION));
					this.eventLines.set(sessionId, lines.length);
				}
			}
			const baselinesDir = join(dir, "baselines");
			if (existsSync(baselinesDir)) {
				for (const file of readdirSync(baselinesDir)) {
					if (!file.endsWith(".json")) continue;
					const sessionId = decodeURIComponent(file.slice(0, -5));
					const files = new Map<string, string | null>();
					for (const [absPath, ref] of Object.entries(readJson<Record<string, unknown>>(join(baselinesDir, file), {}))) {
						const value = isRef(ref) ? blobs.get(ref) : ref;
						files.set(absPath, typeof value === "string" ? value : null);
					}
					this.baselines.set(sessionId, files);
				}
			}
			this.collectBlobs();
		} catch (error) {
			console.error(`state load failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private collectBlobs(): void {
		const dir = this.dir;
		if (!dir || !this.blobs) return;
		const referenced = new Set<string>();
		const walk = (value: unknown): void => {
			if (!value || typeof value !== "object") return;
			if (isRef(value)) {
				referenced.add(value.$blob);
				return;
			}
			for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child);
		};
		for (const name of Object.keys(HEAVY)) walk(readJson<unknown>(join(dir, `${name}.json`), []));
		const baselinesDir = join(dir, "baselines");
		if (existsSync(baselinesDir)) for (const file of readdirSync(baselinesDir)) walk(readJson<unknown>(join(baselinesDir, file), {}));
		this.blobs.collect(referenced);
	}

	snapshot(): { [K in CollectionName]: Item<K>[] } {
		return {
			sessions: this.all("sessions"),
			reviews: this.all("reviews"),
			changesets: this.all("changesets"),
			inbox: this.all("inbox"),
			tasks: this.all("tasks"),
			testRuns: this.all("testRuns"),
			prs: this.all("prs"),
			results: this.all("results"),
			messages: this.all("messages"),
			repos: this.all("repos"),
			notes: this.all("notes"),
			graphLinks: this.all("graphLinks"),
		};
	}

	publicSnapshot(): Partial<{ [K in CollectionName]: Item<K>[] }> {
		const out: Partial<Record<CollectionName, unknown[]>> = {};
		for (const name of COLLECTIONS) if (!HIDDEN.has(name)) out[name] = this.all(name).map((item) => publicView(name, item));
		return out as Partial<{ [K in CollectionName]: Item<K>[] }>;
	}

	persist(): void {
		if (!this.file) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => this.flush(), 400);
	}

	flush(): void {
		const dir = this.dir;
		const blobs = this.blobs;
		if (!this.file || !dir || !blobs) return;
		clearTimeout(this.saveTimer);
		ensureHubDir();
		mkdirSync(dir, { recursive: true });
		for (const name of this.dirty) {
			const items = this.all(name).map((item) => dehydrate(name, bagOf(item), blobs));
			writeAtomic(join(dir, `${name}.json`), JSON.stringify(items));
		}
		this.dirty.clear();
		const eventsDir = join(dir, "events");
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
		if (this.dirtyBaselines.size) mkdirSync(join(dir, "baselines"), { recursive: true });
		for (const sessionId of this.dirtyBaselines) {
			const file = join(dir, "baselines", `${safeName(sessionId)}.json`);
			const files = this.baselines.get(sessionId);
			if (!files) rmSync(file, { force: true });
			else writeAtomic(file, JSON.stringify(Object.fromEntries([...files].map(([absPath, content]) => [absPath, typeof content === "string" && content.length >= BLOB_MIN ? blobs.put(content) : content]))));
		}
		this.dirtyBaselines.clear();
	}

	subscribe(listener: Listener): () => boolean {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(message: StoreMessage): void {
		for (const listener of this.listeners) listener(message);
	}

	all<K extends CollectionName>(name: K): Item<K>[] {
		return [...this.map(name).values()];
	}

	get<K extends CollectionName>(name: K, id: string | undefined): Item<K> | undefined {
		return id === undefined ? undefined : this.map(name).get(id);
	}

	upsert<K extends CollectionName>(name: K, item: Partial<Item<K>> & { id: string }): Item<K> {
		const map = this.map(name);
		const previous = map.get(item.id);
		const next = { ...previous, ...item, updatedAt: Date.now() } as Item<K>;
		map.set(item.id, next);
		const status = bagOf(item).status;
		const previousStatus = previous ? bagOf(previous).status : undefined;
		if (!previous || (name === "reviews" && typeof status === "string" && SETTLED.has(status) && !SETTLED.has(String(previousStatus)))) this.trim(name);
		this.dirty.add(name);
		if (!previous) this.emit({ t: "upsert", coll: name, item: publicView(name, next) });
		else {
			const before = bagOf(publicView(name, previous));
			const after = bagOf(publicView(name, next));
			const fields: Bag = {};
			const unset: string[] = [];
			for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
				if (key === "id" || sameValue(before[key], after[key])) continue;
				if (after[key] === undefined) unset.push(key);
				else fields[key] = after[key];
			}
			fields.updatedAt = bagOf(next).updatedAt;
			this.emit({ t: "patch", coll: name, id: item.id, fields, ...(unset.length ? { unset } : {}) });
		}
		this.persist();
		return next;
	}

	patch<K extends CollectionName>(name: K, id: string, fields: Partial<Item<K>>): Item<K> | undefined {
		if (!this.map(name).has(id)) return undefined;
		return this.upsert(name, { ...fields, id });
	}

	remove(name: CollectionName, id: string): void {
		if (!this.map(name).delete(id)) return;
		this.dirty.add(name);
		this.emit({ t: "remove", coll: name, id });
		this.persist();
	}

	private trim(name: CollectionName): void {
		const limit = LIMITS[name];
		if (!limit) return;
		const map = this.map(name) as Map<string, Bag & { id: string; createdAt?: number }>;
		if (name === "reviews") {
			const settled = this.all("reviews").filter((r) => SETTLED.has(r.status)).sort((a, b) => b.createdAt - a.createdAt);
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
			.filter((item) => (name === "reviews" ? SETTLED.has(String(item.status)) : name === "changesets" ? item.status !== "open" : item.status !== "running") && !(name === "inbox" && !item.resolved && BLOCKING_INBOX.has(String(item.kind))))
			.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
		for (const item of removable.slice(0, map.size - limit)) map.delete(item.id);
	}

	appendEvent(sessionId: string, event: Omit<SessionEvent, "id" | "at">): SessionEvent {
		const list = this.events.get(sessionId) ?? [];
		const entry: SessionEvent = { id: newId("ev"), at: Date.now(), ...event };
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

	sessionEvents(sessionId: string, limit = 200): SessionEvent[] {
		return (this.events.get(sessionId) ?? []).slice(-limit);
	}

	recordBaseline(sessionId: string, absPath: string, content: string | null): void {
		const files = this.baselines.get(sessionId) ?? new Map<string, string | null>();
		if (files.has(absPath)) return;
		files.set(absPath, content);
		this.baselines.set(sessionId, files);
		this.dirtyBaselines.add(sessionId);
		this.persist();
	}

	sessionBaselines(sessionId: string): Map<string, string | null> {
		return this.baselines.get(sessionId) ?? new Map();
	}

	forgetSession(sessionId: string): void {
		this.events.delete(sessionId);
		this.baselines.delete(sessionId);
		this.rewriteEvents.add(sessionId);
		this.pendingEvents.delete(sessionId);
		this.dirtyBaselines.add(sessionId);
		this.remove("sessions", sessionId);
	}
}

export function publicView<K extends CollectionName, T extends Partial<Item<K>>>(name: K, item: T): T {
	const bag = bagOf(item);
	if (name === "changesets") return { ...bag, files: (bag.files as Bag[] | undefined)?.map(({ before, after, ...rest }) => rest) } as unknown as T;
	if (name === "testRuns") {
		if (bag.status === "running") {
			const { tests, ...rest } = bag;
			return { ...rest, detail: false } as unknown as T;
		}
		const { tests, outputTail, ...rest } = bag;
		return { ...rest, testCount: Array.isArray(tests) ? tests.length : 0, detail: false } as unknown as T;
	}
	if (name !== "reviews") return item;
	return {
		...bag,
		oldContent: undefined,
		finalContent: undefined,
		revisions: (bag.revisions as Bag[] | undefined)?.map(({ content, ...rest }) => rest),
	} as unknown as T;
}
