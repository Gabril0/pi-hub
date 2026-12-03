import { useEffect, useRef, useState } from "../vendor/preact-htm.js";
import { liveUpdate } from "./motion.ts";
import type { CollectionName, Collections, HubConfig, InboxItem, SessionEvent, StoreMessage, TestRun } from "../../hub/types.ts";

const COLLECTIONS: CollectionName[] = ["sessions", "reviews", "changesets", "inbox", "tasks", "testRuns", "prs", "results", "messages", "repos", "notes", "graphLinks"];

export interface HubInfo {
	version: number;
	pid: number;
	platform: string;
	dir: string;
	gh: boolean;
}

export type CollectionMaps = { [K in CollectionName]: Map<string, Collections[K]> };

export interface DashboardState extends CollectionMaps {
	connected: boolean;
	loaded: boolean;
	config: HubConfig | null;
	hub: HubInfo | null;
	version: number;
	authError?: boolean;
	events: Map<string, SessionEvent[]>;
}

export interface ToastMessage {
	kind?: string;
	sessionId?: string;
	tone?: "ok" | "warn" | "bad" | string;
	title: string;
	body?: string;
	path?: string;
	ttl?: number;
}

type Listener = (keys: Set<string>) => void;
type Snapshot = Partial<{ [K in CollectionName]: Collections[K][] }> & { config: HubConfig; hub: HubInfo };

function emptyMaps(): CollectionMaps {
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

const state: DashboardState = {
	connected: false,
	loaded: false,
	config: null,
	hub: null,
	version: 0,
	events: new Map(),
	...emptyMaps(),
};

const listeners = new Set<Listener>();
const inboxListeners = new Set<(item: InboxItem) => void>();
const toastListeners = new Set<(message: ToastMessage) => void>();
const ALWAYS = ["sessions", "meta"];
const META = new Set(["connected", "loaded", "config", "hub", "authError", "version"]);
let notifyTimer = 0;
let pendingKeys = new Set<string>();
let tracker: Set<string> | null = null;

function changed(key = "meta"): void {
	state.version++;
	pendingKeys.add(key);
	if (notifyTimer) return;
	notifyTimer = requestAnimationFrame(() => {
		notifyTimer = 0;
		const keys = pendingKeys;
		pendingKeys = new Set();
		liveUpdate(() => {
			for (const listener of listeners) listener(keys);
		});
	});
}

function track(key: string): void {
	if (tracker) tracker.add(META.has(key) ? "meta" : key);
}

export function getState(): DashboardState {
	return state;
}

export function useStore(): DashboardState {
	const [, setVersion] = useState(0);
	const ref = useRef<{ keys: Set<string>; proxy: DashboardState } | null>(null);
	if (!ref.current) {
		const keys = new Set(ALWAYS);
		const proxy = new Proxy(state, {
			get(target, prop, receiver) {
				if (typeof prop === "string") keys.add(META.has(prop) ? "meta" : prop);
				return Reflect.get(target, prop, receiver);
			},
		});
		ref.current = { keys, proxy };
	}
	const current = ref.current;
	tracker = current.keys;
	useEffect(() => {
		const listener: Listener = (changedKeys) => {
			for (const key of changedKeys) {
				if (key === "meta" || current.keys.has(key)) {
					setVersion((v) => v + 1);
					return;
				}
			}
		};
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}, []);
	return current.proxy;
}

export function onInboxItem(listener: (item: InboxItem) => void): () => void {
	inboxListeners.add(listener);
	return () => {
		inboxListeners.delete(listener);
	};
}

export function onToast(listener: (message: ToastMessage) => void): () => void {
	toastListeners.add(listener);
	return () => {
		toastListeners.delete(listener);
	};
}

export function toast(message: ToastMessage): void {
	for (const listener of toastListeners) listener(message);
}

const TOKEN_KEY = "pi-hub-token";

function readStoredToken(): string {
	try {
		return localStorage.getItem(TOKEN_KEY) ?? "";
	} catch {
		return "";
	}
}

let token = readStoredToken();

function captureToken(): void {
	const url = new URL(location.href);
	const fromUrl = url.searchParams.get("token");
	if (!fromUrl) return;
	token = fromUrl;
	try {
		localStorage.setItem(TOKEN_KEY, fromUrl);
	} catch {}
	url.searchParams.delete("token");
	history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(path, {
		method,
		credentials: "omit",
		headers: { "x-hub-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = (await res.json().catch(() => ({}))) as { error?: string };
	if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
	return data as T;
}

function setCollection<K extends CollectionName>(name: K, items: Collections[K][] | undefined): void {
	const map = new Map<string, Collections[K]>();
	for (const item of items ?? []) map.set(item.id, item);
	(state as CollectionMaps)[name] = map as CollectionMaps[K];
}

function collection(name: CollectionName): Map<string, { id: string }> {
	return state[name] as Map<string, { id: string }>;
}

async function loadSnapshot(): Promise<void> {
	const snapshot = await api<Snapshot>("GET", "/api/state");
	for (const name of COLLECTIONS) setCollection(name, snapshot[name]);
	state.config = snapshot.config;
	state.hub = snapshot.hub;
	state.loaded = true;
	for (const name of COLLECTIONS) changed(name);
	changed("meta");
}

function apply(message: StoreMessage): void {
	if (message.t === "upsert") {
		const map = collection(message.coll);
		const isNew = !map.has(message.item.id);
		map.set(message.item.id, message.item);
		if (message.coll === "inbox" && isNew) {
			const item = message.item as InboxItem;
			if (!item.resolved) for (const listener of inboxListeners) listener(item);
		}
		changed(message.coll);
	} else if (message.t === "patch") {
		const map = collection(message.coll);
		const current = map.get(message.id);
		if (!current) return;
		const next: Record<string, unknown> = { ...current, ...message.fields };
		for (const key of message.unset ?? []) delete next[key];
		map.set(message.id, next as { id: string });
		changed(message.coll);
	} else if (message.t === "remove") {
		collection(message.coll).delete(message.id);
		changed(message.coll);
	} else if (message.t === "config") {
		state.config = message.config;
		changed("meta");
	} else if (message.t === "event") {
		const list = state.events.get(message.sessionId);
		if (!list) return;
		list.push(message.event);
		changed("events");
	}
}

export async function loadEvents(sessionId: string): Promise<void> {
	const { events } = await api<{ events: SessionEvent[] }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=400`);
	state.events.set(sessionId, events);
	changed("events");
}

const details = new Map<string, TestRun>();

export async function loadTestRun(id: string): Promise<TestRun> {
	const cached = details.get(id);
	const run = state.testRuns.get(id);
	if (cached && run && cached.updatedAt === run.updatedAt) return cached;
	const { run: full } = await api<{ run: TestRun }>("GET", `/api/tests/${encodeURIComponent(id)}`);
	details.set(id, full);
	const oldest = details.keys().next().value;
	if (details.size > 30 && oldest !== undefined) details.delete(oldest);
	return full;
}

export function connect(): void {
	captureToken();
	let retry = 500;
	const open = async (): Promise<void> => {
		try {
			await loadSnapshot();
		} catch (error) {
			state.connected = false;
			state.authError = /unauthorized/.test(error instanceof Error ? error.message : String(error));
			changed();
			setTimeout(() => void open(), Math.min((retry *= 2), 5000));
			return;
		}
		const source = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);
		source.onopen = () => {
			state.connected = true;
			retry = 500;
			changed();
		};
		source.onmessage = (event: MessageEvent<string>) => apply(JSON.parse(event.data) as StoreMessage);
		source.onerror = () => {
			state.connected = false;
			changed();
			source.close();
			setTimeout(() => void open(), Math.min((retry *= 2), 5000));
		};
	};
	void open();
}

export function sessionOf(id: string | undefined): Collections["sessions"] | undefined {
	return id === undefined ? undefined : state.sessions.get(id);
}

export function allSessions(): Collections["sessions"][] {
	return [...state.sessions.values()];
}

export function readCollection<K extends CollectionName>(name: K): CollectionMaps[K] {
	track(name);
	return state[name];
}

export function sorted<T extends object>(map: Map<string, T>, key: string = "createdAt", desc = true): T[] {
	const valueOf = (item: T): number => {
		const value = (item as Record<string, unknown>)[key];
		return typeof value === "number" ? value : 0;
	};
	return [...map.values()].sort((a, b) => (desc ? valueOf(b) - valueOf(a) : valueOf(a) - valueOf(b)));
}

export function pendingReviews(): Collections["reviews"][] {
	track("reviews");
	return sorted(state.reviews, "createdAt", false).filter((r) => r.status === "pending" || r.status === "thinking");
}

export function openChangesets(): Collections["changesets"][] {
	track("changesets");
	return sorted(state.changesets, "createdAt", false).filter((c) => c.status === "open");
}

export function openInbox(): InboxItem[] {
	track("inbox");
	return sorted(state.inbox).filter((i) => !i.resolved);
}
