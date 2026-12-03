import { useEffect, useRef, useState } from "../vendor/preact-htm.js";
import { liveUpdate } from "./motion.js";

const COLLECTIONS = ["sessions", "reviews", "changesets", "inbox", "tasks", "testRuns", "prs", "results", "messages", "repos", "notes", "graphLinks"];

const state = {
	connected: false,
	loaded: false,
	config: null,
	hub: null,
	version: 0,
	events: new Map(),
	...Object.fromEntries(COLLECTIONS.map((name) => [name, new Map()])),
};

const listeners = new Set();
const inboxListeners = new Set();
const toastListeners = new Set();
const ALWAYS = ["sessions", "meta"];
const META = new Set(["connected", "loaded", "config", "hub", "authError", "version"]);
let notifyTimer = null;
let pendingKeys = new Set();
let tracker = null;

function changed(key = "meta") {
	state.version++;
	pendingKeys.add(key);
	if (notifyTimer) return;
	notifyTimer = requestAnimationFrame(() => {
		notifyTimer = null;
		const keys = pendingKeys;
		pendingKeys = new Set();
		liveUpdate(() => {
			for (const listener of listeners) listener(keys);
		});
	});
}

function track(key) {
	if (tracker && typeof key === "string") tracker.add(META.has(key) ? "meta" : key);
}

export function getState() {
	return state;
}

export function useStore() {
	const [, setVersion] = useState(0);
	const ref = useRef(null);
	if (!ref.current) {
		const keys = new Set(ALWAYS);
		const proxy = new Proxy(state, {
			get(target, prop) {
				if (typeof prop === "string") keys.add(META.has(prop) ? "meta" : prop);
				return target[prop];
			},
		});
		ref.current = { keys, proxy };
	}
	tracker = ref.current.keys;
	useEffect(() => {
		const listener = (changedKeys) => {
			for (const key of changedKeys) {
				if (key === "meta" || ref.current.keys.has(key)) {
					setVersion((v) => v + 1);
					return;
				}
			}
		};
		listeners.add(listener);
		return () => listeners.delete(listener);
	}, []);
	return ref.current.proxy;
}

export function onInboxItem(listener) {
	inboxListeners.add(listener);
	return () => inboxListeners.delete(listener);
}

export function onToast(listener) {
	toastListeners.add(listener);
	return () => toastListeners.delete(listener);
}

export function toast(message) {
	for (const listener of toastListeners) listener(message);
}

const TOKEN_KEY = "pi-hub-token";

function readStoredToken() {
	try {
		return localStorage.getItem(TOKEN_KEY) ?? "";
	} catch {
		return "";
	}
}

let token = readStoredToken();

function captureToken() {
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

export async function api(method, path, body) {
	const res = await fetch(path, {
		method,
		credentials: "omit",
		headers: { "x-hub-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
	return data;
}

async function loadSnapshot() {
	const snapshot = await api("GET", "/api/state");
	for (const name of COLLECTIONS) {
		state[name] = new Map((snapshot[name] ?? []).map((item) => [item.id, item]));
	}
	state.config = snapshot.config;
	state.hub = snapshot.hub;
	state.loaded = true;
	for (const name of COLLECTIONS) changed(name);
	changed("meta");
}

function apply(message) {
	if (message.t === "upsert") {
		const isNew = !state[message.coll].has(message.item.id);
		state[message.coll].set(message.item.id, message.item);
		if (message.coll === "inbox" && isNew && !message.item.resolved) for (const listener of inboxListeners) listener(message.item);
		changed(message.coll);
	} else if (message.t === "patch") {
		const current = state[message.coll].get(message.id);
		if (!current) return;
		const next = { ...current, ...message.fields };
		for (const key of message.unset ?? []) delete next[key];
		state[message.coll].set(message.id, next);
		changed(message.coll);
	} else if (message.t === "remove") {
		state[message.coll].delete(message.id);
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

export async function loadEvents(sessionId) {
	const { events } = await api("GET", `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=400`);
	state.events.set(sessionId, events);
	changed("events");
}

const details = new Map();

export async function loadTestRun(id) {
	const cached = details.get(id);
	const run = state.testRuns.get(id);
	if (cached && run && cached.updatedAt === run.updatedAt) return cached;
	const { run: full } = await api("GET", `/api/tests/${encodeURIComponent(id)}`);
	details.set(id, full);
	if (details.size > 30) details.delete(details.keys().next().value);
	return full;
}

export function connect() {
	captureToken();
	let source;
	let retry = 500;
	const open = async () => {
		try {
			await loadSnapshot();
		} catch (error) {
			state.connected = false;
			state.authError = /unauthorized/.test(error.message);
			changed();
			setTimeout(open, Math.min((retry *= 2), 5000));
			return;
		}
		source = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);
		source.onopen = () => {
			state.connected = true;
			retry = 500;
			changed();
		};
		source.onmessage = (event) => apply(JSON.parse(event.data));
		source.onerror = () => {
			state.connected = false;
			changed();
			source.close();
			setTimeout(open, Math.min((retry *= 2), 5000));
		};
	};
	open();
}

export function sessionOf(id) {
	return state.sessions.get(id);
}

export function allSessions() {
	return [...state.sessions.values()];
}

export function readCollection(name) {
	track(name);
	return state[name];
}

export function sorted(map, key = "createdAt", desc = true) {
	return [...map.values()].sort((a, b) => (desc ? (b[key] ?? 0) - (a[key] ?? 0) : (a[key] ?? 0) - (b[key] ?? 0)));
}

export function pendingReviews() {
	track("reviews");
	return sorted(state.reviews, "createdAt", false).filter((r) => r.status === "pending" || r.status === "thinking");
}

export function openChangesets() {
	track("changesets");
	return sorted(state.changesets, "createdAt", false).filter((c) => c.status === "open");
}

export function openInbox() {
	track("inbox");
	return sorted(state.inbox).filter((i) => !i.resolved);
}
