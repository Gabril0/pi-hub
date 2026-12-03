import { html, render, useEffect, useRef, useState } from "./vendor/preact-htm.js";
import type { Changeset, Review } from "../hub/types.ts";
import { type ToastMessage, connect, getState, onInboxItem, onToast, openChangesets, openInbox, pendingReviews, sessionOf, sorted, useStore } from "./lib/store.ts";
import { LineStats, Modal, SessionChip, colorOf, isTyping, navigate, sessionName, useRoute, useTick } from "./lib/util.ts";
import { chime } from "./lib/sound.ts";
import { TweenText, installMotion, useActivity } from "./lib/motion.ts";
import { Icon } from "./lib/icons.ts";
import { InboxView } from "./views/inbox.ts";
import { AgentsView, AgentDetail, SpawnDialog, BroadcastDialog } from "./views/agents.ts";
import { ReviewView, ReviewsView } from "./views/review.ts";
import { ChangesetView } from "./views/changeset.ts";
import { TestsView } from "./views/tests.ts";
import { TasksView } from "./views/tasks.ts";
import { PrsView } from "./views/prs.ts";
import { ResultsView } from "./views/results.ts";
import { SettingsView } from "./views/settings.ts";
import { GraphView } from "./views/graph.ts";

const NAV = [
	{ name: "inbox", label: "Inbox", icon: "inbox", key: "1" },
	{ name: "reviews", label: "Diff review", icon: "diff", key: "2" },
	{ name: "agents", label: "Agents", icon: "agents", key: "3" },
	{ name: "tests", label: "Tests", icon: "tests", key: "4" },
	{ name: "tasks", label: "Tasks", icon: "tasks", key: "5" },
	{ name: "prs", label: "Pull requests", icon: "pr", key: "6" },
	{ name: "results", label: "Results", icon: "results", key: "7" },
	{ name: "graph", label: "Graph", icon: "graph", key: "8" },
	{ name: "settings", label: "Settings", icon: "settings", key: "9" },
];


function Clock() {
	useTick(1000);
	const now = new Date();
	return html`<div class="clock-pod">
		<div class="clock-time">${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>
		<div class="clock-date">${now.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}</div>
	</div>`;
}

interface ShownToast extends ToastMessage {
	toastId: number;
	ttl: number;
	local?: boolean;
}

function Toasts() {
	const [toasts, setToasts] = useState<ShownToast[]>([]);
	const state = useStore();
	const push = (item: ToastMessage & { local?: boolean }, ttl: number): void => {
		const toast: ShownToast = { ...item, toastId: Math.random(), ttl };
		setToasts((list) => [...list.slice(-3), toast]);
		setTimeout(() => setToasts((list) => list.filter((t) => t.toastId !== toast.toastId)), ttl);
	};
	useEffect(() => onToast((item) => push({ ...item, local: true }, 5000)), []);
	useEffect(
		() =>
			onInboxItem((item) => {
				if (getState().config?.notifications?.digest && item.priority === "fyi") return;
				push(item, 7000);
				const prefs = state.config?.notifications;
				if (prefs?.enabled === false || prefs?.kinds?.[item.kind] === false) return;
				if (prefs?.sound !== false) chime(item.kind);
				if (document.hidden && "Notification" in window && Notification.permission === "granted") {
					const session = sessionOf(item.sessionId);
					const n = new Notification(`${session ? `[${sessionName(session)}] ` : ""}${item.title}`, { body: item.body ?? "", tag: item.id, icon: "/favicon.svg" });
					n.onclick = () => {
						focus();
						navigate(item.path ?? "#/inbox");
					};
				}
			}),
		[],
	);
	const card = (t: ShownToast) => {
		const session = sessionOf(t.sessionId);
		const dismiss = () => setToasts((list) => list.filter((x) => x.toastId !== t.toastId));
		return html`<div key=${t.toastId} class=${`card glossy toast ${t.local ? "local" : ""} ${t.tone ? `tone-${t.tone}` : ""}`} style=${`--c:${colorOf(session)};--ttl:${t.ttl}ms`} onClick=${() => (t.local ? dismiss() : navigate(t.path ?? "#/inbox"))}>
			<div class="accent-bar"></div>
			<div class="row small faint"><${Icon} name=${t.kind} size=${13} /> ${session ? sessionName(session) : "hub"}</div>
			<div class="toast-title">${t.title}</div>
			${t.body ? html`<div class="small muted ellipsis toast-body">${t.body}</div>` : null}
		</div>`;
	};
	return html`<div class="toast-stack">${toasts.map(card)}</div>`;
}

function Shell() {
	const state = useStore();
	const route = useRoute();
	const [dialog, setDialog] = useState<"spawn" | "broadcast" | null>(null);
	const inbox = openInbox();
	const reviews = pendingReviews();
	const changes = openChangesets();
	type Pending = { type: "review"; item: Review } | { type: "changeset"; item: Changeset };
	const pending: Pending[] = [...reviews.map((item): Pending => ({ type: "review", item })), ...changes.map((item): Pending => ({ type: "changeset", item }))].sort((a, b) => (a.item.createdAt ?? 0) - (b.item.createdAt ?? 0));
	const sessions = sorted(state.sessions, "createdAt", false);
	const online = sessions.filter((s) => s.online);
	const failing = [...state.testRuns.values()].filter((r) => r.status === "failed" && r.source !== "sandbox" && Date.now() - (r.createdAt ?? 0) < 3600_000).length;
	const needsYou = inbox.filter((item) => item.priority !== "fyi").length;
	const blocked = online.filter((s) => s.status === "waiting");
	const openTasks = [...state.tasks.values()].filter((t) => t.status !== "done").length;
	const badges: Record<string, number> = { inbox: needsYou || inbox.length, reviews: reviews.length + changes.length, agents: online.length, tests: failing, tasks: openTasks };
	const urgent: Record<string, boolean> = { inbox: needsYou > 0, reviews: true, tests: true };
	const orb = useRef();
	useActivity(orb, Math.min(online.filter((s) => s.status === "working").length / 2, 1));

	useEffect(() => {
		const count = inbox.length;
		document.title = count ? `(${count}) pi hub` : "pi hub";
	}, [inbox.length]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
			if ((route.name === "review" || route.name === "changeset") && route.id) return;
			const nav = NAV.find((n) => n.key === e.key);
			if (nav) navigate(`#/${nav.name}`);
		};
		addEventListener("keydown", onKey);
		return () => removeEventListener("keydown", onKey);
	}, [route.name, route.id]);

	useEffect(() => {
		if ("Notification" in window && Notification.permission === "default") {
			const ask = () => Notification.requestPermission();
			addEventListener("click", ask, { once: true });
		}
	}, []);

	let view;
	switch (route.name) {
		case "review":
			view = route.id ? html`<${ReviewView} id=${route.id} key=${route.id} />` : html`<${ReviewsView} />`;
			break;
		case "reviews":
			view = html`<${ReviewsView} />`;
			break;
		case "changeset":
			view = route.id ? html`<${ChangesetView} id=${route.id} key=${route.id} />` : html`<${ReviewsView} />`;
			break;
		case "agents":
			view = route.id ? html`<${AgentDetail} id=${route.id} key=${route.id} />` : html`<${AgentsView} />`;
			break;
		case "tests":
			view = html`<${TestsView} id=${route.id} />`;
			break;
		case "tasks":
			view = html`<${TasksView} />`;
			break;
		case "prs":
			view = html`<${PrsView} />`;
			break;
		case "results":
			view = html`<${ResultsView} id=${route.id} />`;
			break;
		case "graph":
			view = html`<${GraphView} focus=${route.id} />`;
			break;
		case "settings":
			view = html`<${SettingsView} />`;
			break;
		default:
			view = html`<${InboxView} />`;
	}

	if (state.authError) {
		return html`<div class="auth-screen">
			<div class="card glossy auth-card">
				<div class="orb auth-orb">π</div>
				<h2>Link expired</h2>
				<p>This dashboard link expired (the hub restarted). Run <code>/hub</code> inside pi to open a fresh one.</p>
			</div>
		</div>`;
	}

	return html`<div class="shell">
		<header class="topbar">
			<div class="brand">
				<div class="orb" ref=${orb}>π</div>
				<div class="brand-text">
					<div class="brand-name">pi hub</div>
					<div class="brand-sub"><${TweenText} value=${online.length} /> agent${online.length === 1 ? "" : "s"} online</div>
				</div>
			</div>
			<${Clock} />
			<div class="session-strip">
				${sessions
					.filter((s) => s.online || Date.now() - (s.lastSeen ?? 0) < 6 * 3600_000)
					.map((s) => html`<${SessionChip} key=${s.id} session=${s} showStatus=${true} on=${route.name === "agents" && route.id === s.id} onClick=${() => navigate(`#/agents/${encodeURIComponent(s.id)}`)} />`)}
			</div>
			${blocked.length ? html`<a class="waiting-chip" href="#/inbox" title=${blocked.map((s) => sessionName(s)).join(", ")}><span class="waiting-dot"></span><${TweenText} value=${blocked.length} /><span class="waiting-label">waiting on you</span></a>` : null}
			<button class="btn sm" onClick=${() => setDialog("broadcast")} title="Message every online agent"><${Icon} name="broadcast" size=${14} /><span class="btn-label">Broadcast</span></button>
			<button class="btn sm primary" title="Start a new pi agent" onClick=${() => setDialog("spawn")}><${Icon} name="plus" size=${14} /><span class="btn-label">New agent</span></button>
			<div class="link-led" title=${state.connected ? "live" : "reconnecting"}><span class=${`led ${state.connected ? "on" : ""}`}></span><span class="btn-label">${state.connected ? "live" : state.loaded ? "reconnecting" : "connecting"}</span></div>
		</header>
		<nav class="rail">
			<div class="rail-section">Mission control</div>
			${NAV.map(
				(item) => html`<a class=${`nav-item ${route.name === item.name || (item.name === "reviews" && (route.name === "review" || route.name === "changeset")) ? "active" : ""}`} href=${`#/${item.name}`}>
					<span class="nav-icon"><${Icon} name=${item.icon} /></span>${item.label}
					${badges[item.name] ? html`<span class=${`nav-badge ${urgent[item.name] ? "" : "calm"}`}><${TweenText} value=${badges[item.name]} /></span>` : null}
				</a>`,
			)}
			<div class="rail-section">Pending reviews</div>
			${pending.slice(0, 8).map((entry) => {
				const { type, item } = entry;
				const href = type === "review" ? `#/review/${item.id}` : `#/changeset/${item.id}`;
				const active = route.hash === href;
				const label = entry.type === "review" ? entry.item.path.split("/").pop() : entry.item.title || `${entry.item.files?.length ?? 0} files`;
				const kind = entry.type === "changeset" ? entry.item.kind : undefined;
				return html`<a key=${item.id} class=${`list-row rail-pending ${active ? "active" : ""}`} style=${`--c:${colorOf(item.sessionId)}`} href=${href} title=${entry.type === "review" ? entry.item.path : entry.item.title}>
					<span class="dot" style=${`--c:${colorOf(item.sessionId)}`}></span>
					${type === "changeset" ? html`<span class="rail-kind">${kind === "turn" ? "turn" : "$"}</span>` : null}
					<span class=${`ellipsis small ${kind === "bash" ? "mono" : ""}`} style="flex:1">${label}</span>
					<${LineStats} stats=${item.stats} class="tiny" />
				</a>`;
			})}
			${pending.length > 8 ? html`<a class="tiny faint" style="padding:0 10px" href="#/reviews">+${pending.length - 8} more</a>` : null}
			${pending.length ? null : html`<div class="tiny faint" style="padding:0 6px">Nothing waiting on you ✦</div>`}
		</nav>
		<main class="main">${view}</main>
		<${Toasts} />
		${dialog === "spawn" ? html`<${Modal} onClose=${() => setDialog(null)}><${SpawnDialog} onClose=${() => setDialog(null)} /><//>` : null}
		${dialog === "broadcast" ? html`<${Modal} onClose=${() => setDialog(null)}><${BroadcastDialog} onClose=${() => setDialog(null)} /><//>` : null}
	</div>`;
}

const appRoot = document.getElementById("app");
if (appRoot) {
	installMotion(appRoot);
	connect();
	render(html`<${Shell} />`, appRoot);
}
