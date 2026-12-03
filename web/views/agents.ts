import { type VNode, html, useEffect, useState } from "../vendor/preact-htm.js";
import type { DiscoveredProcess } from "../../hub/discovery.ts";
import type { ModelInfo, ProgressStep, Session, SessionEvent, Task, Usage } from "../../hub/types.ts";
import type { DashboardState } from "../lib/store.ts";

interface Workspace {
	key: string;
	path?: string;
	title: string;
	sessions: { id: string; slot: number | null }[];
	unconnected: DiscoveredProcess[];
}

interface Group {
	key: string;
	path: string | undefined;
	title: string;
	sessions: Session[];
	unconnected: DiscoveredProcess[];
}

interface SpawnResult {
	ok?: boolean;
	via?: string;
	cwd?: string;
	branch?: string;
	error?: string;
}
import { Meter } from "../lib/motion.ts";
import { api, loadEvents, sessionOf, sorted, toast, useStore } from "../lib/store.ts";
import { Empty, Stat, Markdown, MonoBadge, SessionChip, Status, Switch, baseName, clock, colorOf, compact, duration, money, navigate, sessionName, timeAgo, useTick, workspaceOf, valueOf, errorText } from "../lib/util.ts";
import { SessionChanges } from "./review.ts";

const TL_ICONS: Record<string, string> = {
	agent_start: "▶",
	agent_end: "■",
	assistant: "💬",
	tool: "⚙",
	tool_error: "✗",
	review: "◧",
	changeset: "⧉",
	progress: "☰",
	summary: "✦",
	test: "✓",
	question: "?",
	answer: "↳",
	message_in: "⇠",
	message_out: "⇢",
	error: "!",
};

const REVIEW_MODES = [
	{ mode: "gate", label: "per edit", title: "Approve each edit before it touches disk" },
	{ mode: "checkpoint", label: "per turn", title: "The agent edits freely; each turn is reviewed as one changeset" },
];

export function ReviewModeToggle({ session, showLabel = true }: { session: Session; showLabel?: boolean }): VNode {
	const current = session.reviewMode === "checkpoint" ? "checkpoint" : "gate";
	const choose = (mode: string): void => {
		if (mode === current) return;
		api("POST", `/api/sessions/${encodeURIComponent(session.id)}/mode`, { mode }).catch((error: unknown) => toast({ kind: "error", sessionId: session.id, tone: "bad", title: "Could not change review mode", body: errorText(error) }));
	};
	return html`<div class="row review-mode" style="gap:8px">
		${showLabel ? html`<span class="small muted">Review</span>` : null}
		<div class="segmented">
			${REVIEW_MODES.map((m) => html`<button class=${current === m.mode ? "on" : ""} title=${m.title} onClick=${() => choose(m.mode)}>${m.label}</button>`)}
		</div>
	</div>`;
}

export function knownModels(sessions: Session[]): ModelInfo[] {
	const found = new Map<string, ModelInfo>();
	for (const session of sessions) for (const model of session.models ?? []) if (!found.has(model.id)) found.set(model.id, model);
	return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function ModelPicker({ session }: { session: Session }): VNode {
	const state = useStore();
	const fallback = state.config?.models?.default || "";
	const choice = session.modelChoice || "";
	const models = session.models ?? [];
	const listed: ModelInfo[] = models.some((model) => model.id === choice) || !choice || choice === "@own" ? models : [{ id: choice, name: choice }, ...models];
	const choose = (model: string): void => {
		api("POST", `/api/sessions/${encodeURIComponent(session.id)}/model`, { model }).catch((error: unknown) => toast({ kind: "error", sessionId: session.id, tone: "bad", title: "Could not change the model", body: errorText(error) }));
	};
	const wanted = choice === "@own" ? "" : choice || fallback;
	const waiting = wanted && session.model !== wanted;
	return html`<label class="row model-picker" style="gap:8px">
		<span class="small muted">Model</span>
		<select class="input" aria-label=${`Model for ${sessionName(session)}`} value=${choice} disabled=${!models.length} onChange=${(e: Event) => choose(valueOf(e))}>
			<option value="">${fallback ? `Default for all agents (${fallback})` : `Its own choice (${session.model ?? "unknown"})`}</option>
			${fallback ? html`<option value="@own">Keep its own (${session.model ?? "unknown"})</option>` : null}
			${listed.map((model: ModelInfo) => html`<option value=${model.id}>${model.id}${model.name && model.name !== model.id.split("/").slice(1).join("/") ? ` · ${model.name}` : ""}</option>`)}
		</select>
		${!models.length ? html`<span class="tiny faint">Waiting for the agent to list its models</span>` : waiting ? html`<span class="tiny faint">${session.online ? "switching…" : "applies when it reconnects"}</span>` : null}
	</label>`;
}

const TRUST_CHOICES = [
	{ label: "Review", mode: "review" },
	{ label: "Auto 15m", mode: "auto", minutes: 15 },
	{ label: "Auto 1h", mode: "auto", minutes: 60 },
	{ label: "Always auto", mode: "auto", minutes: 0 },
];

function minutesLeft(until: number): number {
	return Math.max(1, Math.round((until - Date.now()) / 60_000));
}

export function TrustControl({ session }: { session: Session }): VNode {
	const auto = session.trust === "auto";
	const current = !auto ? "review" : session.trustUntil ? "timed" : "always";
	const choose = (choice: { mode: string; minutes?: number }): Promise<unknown> => api("POST", `/api/sessions/${encodeURIComponent(session.id)}/trust`, { mode: choice.mode, minutes: choice.minutes }).catch((error: unknown) => toast({ kind: "error", tone: "bad", title: "Could not change trust", body: errorText(error) }));
	return html`<div class="row trust-control" style="gap:8px">
		<span class="small muted">Approval</span>
		<div class="segmented">
			${TRUST_CHOICES.map((choice) => {
				const on = choice.mode === "review" ? current === "review" : choice.minutes ? current === "timed" && session.trustMinutes === choice.minutes : current === "always";
				return html`<button class=${on ? "on" : ""} title=${choice.mode === "auto" ? "Changes are approved without a review" : "Every change waits for you"} onClick=${() => choose(choice)}>${choice.label}</button>`;
			})}
		</div>
		${current === "timed" ? html`<span class="pill warn">auto for ${minutesLeft(session.trustUntil ?? Date.now())} more min</span>` : null}
	</div>`;
}

export function AgentFlags({ session }: { session: Session }): VNode | null {
	const flags = session.flags ?? {};
	return html`${flags.stuck ? html`<span class="pill bad" title="The same tool failed the same way three times">↻ stuck</span>` : null}
		${flags.stalled && session.status === "working" ? html`<span class="pill warn" title="No activity for a while">… quiet</span>` : null}
		${flags.budget ? html`<span class="pill bad" title="This run passed the cost limit">$ over budget</span>` : null}
		${session.online && session.bufferDepth === 3 ? html`<span class="pill ok" title="You approve almost everything from this agent, so it works two diffs ahead">2 ahead</span>` : null}
		${session.online && session.bufferDepth === 1 && session.reviewMode !== "checkpoint" ? html`<span class="pill" title="You deny this agent often, so it waits for each review instead of working ahead">no buffer</span>` : null}`;
}

function UsageByModel({ session }: { session: Session }): VNode | null {
	const entries: [string, Usage][] = Object.entries(session.usageByModel ?? {}).sort((a, b) => b[1].cost - a[1].cost);
	if (!entries.length) return null;
	return html`<div class="usage-models">
		${entries.map(([model, usage]) => html`<div class="row tiny"><span class="mono ellipsis" style="flex:1">${model}</span><span class="faint">${compact(usage.input + usage.output)} tokens</span><span>${money(usage.cost)}</span></div>`)}
	</div>`;
}

function contextPercent(session: Session): number | undefined {
	const pct = session.context?.percent;
	return typeof pct === "number" ? Math.round(pct) : undefined;
}

export function Progress({ session, limit = 6 }: { session: Session; limit?: number }): VNode | null {
	const steps = session.progress?.steps ?? [];
	if (!steps.length) return null;
	const done = steps.filter((s) => s.status === "done").length;
	const marks: Record<string, string> = { done: "✓", active: "▸", blocked: "✗", pending: "○" };
	return html`<div class="col" style="gap:8px">
		<div class="row small"><span class="muted">Plan</span><span class="spacer"></span><span class="faint">${done}/${steps.length}</span></div>
		<${Meter} value=${(done / steps.length) * 100} color=${colorOf(session)} />
		<div class="steps">
			${steps.slice(0, limit).map((s: ProgressStep) => html`<div class=${`step ${s.status}`}><span class="mark">${marks[s.status] ?? "○"}</span><span>${s.title}</span></div>`)}
			${steps.length > limit ? html`<div class="tiny faint">+${steps.length - limit} more</div>` : null}
		</div>
		${session.progress?.note ? html`<div class="small muted">${session.progress.note}</div>` : null}
	</div>`;
}

function QuickMessage({ session }: { session: Session }): VNode {
	const [text, setText] = useState("");
	const [sent, setSent] = useState(false);
	const send = async () => {
		if (!text.trim()) return;
		await api("POST", `/api/sessions/${encodeURIComponent(session.id)}/message`, { text, deliverAs: "steer" });
		setText("");
		setSent(true);
		setTimeout(() => setSent(false), 1500);
	};
	return html`<div class="row">
		<input
			class="input"
			style="padding:8px 12px"
			placeholder=${session.online ? (sent ? "sent ✓" : `Message ${sessionName(session)}…`) : "offline"}
			disabled=${!session.online}
			value=${text}
			onInput=${(e: Event) => setText(valueOf(e))}
			onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && send()}
			onClick=${(e: MouseEvent) => e.stopPropagation()}
		/>
	</div>`;
}

function AgentCard({ session }: { session: Session }): VNode {
	const state = useStore();
	const reviews = [...state.reviews.values()].filter((r) => r.sessionId === session.id && (r.status === "pending" || r.status === "thinking"));
	const questions = [...state.inbox.values()].filter((i) => i.sessionId === session.id && i.kind === "question" && !i.resolved);
	const pct = contextPercent(session);
	const elapsed = session.status === "working" && session.runStartedAt ? Date.now() - session.runStartedAt : undefined;
	return html`<div class="card glossy agent-card" style=${`--c:${colorOf(session)}`}>
		<div class="accent-bar"></div>
		<div class="row">
			<${MonoBadge} session=${session} large=${true} />
			<a class="agent-name" style="color:var(--ink)" href=${`#/agents/${encodeURIComponent(session.id)}`}>${sessionName(session)}</a>
			<span class="spacer"></span>
			<${Status} value=${session.online ? session.status : "offline"} />
		</div>
		<div class="agent-meta">
			${session.repo ? html`<span>⌂ ${session.repo}${session.branch ? html` <span class="faint">@${session.branch}</span>` : null}</span>` : null}
			${session.model ? html`<span class="ellipsis" style="max-width:180px">◆ ${session.model.split("/").pop()}</span>` : null}
			${session.tmuxPane ? html`<span title="tmux pane">▣ pane ${session.tmuxPane}</span>` : null}
			${session.trust === "auto" ? html`<span class="pill warn">auto-approve${session.trustUntil ? ` · ${minutesLeft(session.trustUntil ?? Date.now())}m` : ""}</span>` : null}
			${session.reviewMode === "checkpoint" ? html`<span class="pill accent" title="Each turn is reviewed as one changeset">checkpoint</span>` : null}
			<${AgentFlags} session=${session} />
		</div>
		${reviews.length || questions.length
			? html`<div class="row wrap agent-pills">
					${reviews.map((r) => html`<a class="pill warn" title=${`Review ${r.path}`} href=${`#/review/${r.id}`}>◧ ${r.path.split("/").pop()}</a>`)}
					${questions.map((q) => html`<a class="pill accent" title=${q.title} href="#/inbox">? ${q.title}</a>`)}
				</div>`
			: null}
		${session.currentPrompt ? html`<div class="agent-task">${session.currentPrompt}</div>` : html`<div class="agent-task faint">No task yet</div>`}
		<${Progress} session=${session} limit=${4} />
		${session.summary?.text
			? html`<div class="well small"><${Markdown} text=${session.summary.text} /></div>`
			: session.lastMessage
				? html`<div class="well small muted last-message"><${Markdown} text=${session.lastMessage} /></div>`
				: null}
		${session.lastTool && session.status === "working" ? html`<div class="tiny faint ellipsis">⚙ ${session.lastTool.name} ${session.lastTool.summary} · ${timeAgo(session.lastTool.at)}</div>` : null}
		<div class="stats">
			<${Stat} value=${money(session.usage?.cost)} label="cost" />
			<${Stat} value=${compact((session.usage?.input ?? 0) + (session.usage?.output ?? 0) + (session.usage?.cacheRead ?? 0))} label="tokens" />
			<${Stat} value=${pct !== undefined ? `${pct}%` : "–"} label="context" />
			<${Stat}
				value=${elapsed ? duration(elapsed) : session.lastTest ? (session.lastTest.status === "passed" ? "pass" : "fail") : "–"}
				label=${elapsed ? "running" : "tests"}
				tone=${!elapsed && session.lastTest ? (session.lastTest.status === "passed" ? "ok" : "bad") : undefined}
			/>
		</div>
		<${QuickMessage} session=${session} />
		<div class="row">
			<button class="btn sm" onClick=${() => navigate(`#/agents/${encodeURIComponent(session.id)}`)}>Details</button>
			<button class="btn sm" disabled=${!session.online} onClick=${() => api("POST", `/api/sessions/${encodeURIComponent(session.id)}/focus`)} title="Focus the terminal pane">⤢ Jump</button>
			<span class="spacer"></span>
			${session.status === "working" ? html`<button class="btn sm bad" onClick=${() => api("POST", `/api/sessions/${encodeURIComponent(session.id)}/abort`)}>■ Stop</button>` : null}
		</div>
	</div>`;
}

export function AgentsView() {
	const state = useStore();
	useTick(5000);
	const [showOffline, setShowOffline] = useState(false);
	const sessions = sorted(state.sessions, "createdAt", false);
	const online = sessions.filter((s) => s.online);
	const offline = sessions.filter((s) => !s.online);
	const totalCost = sessions.reduce((sum, s) => sum + (s.usage?.cost ?? 0), 0);
	const working = online.filter((s) => s.status === "working").length;
	const waiting = online.filter((s) => s.status === "waiting").length;
	const discovered = useWorkspaces(online.length);
	const groups = workspaceGroups(online, discovered);
	const unconnected = groups.reduce((n, g) => n + g.unconnected.length, 0);
	return html`<div class="page">
		<div class="page-head">
			<div>
				<h1 class="page-title">Agents</h1>
				<div class="page-sub">${online.length} online · ${working} working · ${waiting} waiting on you${unconnected ? html` · <span class="warn-text">${unconnected} not connected</span>` : ""} · ${money(totalCost)} total</div>
			</div>
			<div class="spacer"></div>
			<button class=${`btn sm ${showOffline ? "pressed" : ""}`} onClick=${() => setShowOffline(!showOffline)}>Offline (${offline.length})</button>
		</div>
		${groups.length
			? groups.map((g) => html`<${WorkspaceGroup} key=${g.key} group=${g} />`)
			: html`<${Empty} icon="◉" title="No agents connected">Start <code>pi</code> with the pi-hub extension installed, or spawn one with “New agent”.<//>`}
		${showOffline && offline.length
			? html`<h3 class="muted" style="margin:28px 0 12px">Offline</h3>
				<div class="grid cards">${offline.map((s) => html`<${AgentCard} key=${s.id} session=${s} />`)}</div>`
			: null}
	</div>`;
}

function useWorkspaces(onlineCount: number): { workspaces: Workspace[] } | null {
	const [data, setData] = useState<{ workspaces: Workspace[] } | null>(null);
	useEffect(() => {
		let alive = true;
		const load = (): Promise<void> => api<{ workspaces: Workspace[] }>("GET", "/api/workspaces").then((d) => {
			if (alive) setData(d);
		}).catch(() => {});
		load();
		const timer = setInterval(load, 10000);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, [onlineCount]);
	return data;
}

function workspaceGroups(online: Session[], discovered: { workspaces: Workspace[] } | null): Group[] {
	const groups = new Map<string, Group>();
	const ensure = (key: string, path: string | undefined): Group => {
		const existing = groups.get(key);
		if (existing) return existing;
		const created: Group = { key, path, title: String(path ?? key).split(/[\\/]/).filter(Boolean).pop() ?? key, sessions: [], unconnected: [] };
		groups.set(key, created);
		return created;
	};
	for (const session of online) ensure(workspaceOf(session), session.repoRoot || session.cwd).sessions.push(session);
	for (const workspace of discovered?.workspaces ?? []) {
		if (!workspace.unconnected?.length) continue;
		const match = [...groups.values()].find((g) => g.sessions.some((s) => workspace.sessions?.some((w) => w.id === s.id)));
		(match ?? ensure(workspace.key, workspace.path)).unconnected.push(...workspace.unconnected);
	}
	return [...groups.values()].sort((a, b) => b.sessions.length + b.unconnected.length - (a.sessions.length + a.unconnected.length) || a.title.localeCompare(b.title));
}

function WorkspaceGroup({ group }: { group: Group }): VNode {
	const count = group.sessions.length + group.unconnected.length;
	return html`<section class="workspace">
		<div class="workspace-head">
			<span class="workspace-title">⌂ ${group.title}</span>
			<span class="pill">${count} agent${count === 1 ? "" : "s"}</span>
			${group.unconnected.length ? html`<span class="pill warn">${group.unconnected.length} not connected</span>` : null}
			<span class="workspace-path mono tiny faint ellipsis" title=${group.path ?? ""}>${group.path ?? ""}</span>
		</div>
		<div class="grid cards">
			${group.sessions.map((s: Session) => html`<${AgentCard} key=${s.id} session=${s} />`)}
			${group.unconnected.map((p: DiscoveredProcess) => html`<${UnconnectedAgent} key=${p.pid} proc=${p} />`)}
		</div>
	</section>`;
}

function UnconnectedAgent({ proc }: { proc: DiscoveredProcess }): VNode {
	return html`<div class="card agent-card unconnected">
		<div class="row">
			<span class="mono-badge lg dim" style="--c:var(--warn)">π</span>
			<span class="agent-name">pi · pid ${proc.pid}</span>
			<span class="spacer"></span>
			<span class="status waiting">not connected</span>
		</div>
		<div class="agent-meta">
			${proc.tmuxLocation ? html`<span title="tmux location">▣ ${proc.tmuxLocation}</span>` : null}
			${proc.tmuxPane ? html`<span title="tmux pane">pane ${proc.tmuxPane}</span>` : null}
			${proc.startedAt ? html`<span>started ${timeAgo(proc.startedAt)} ago</span>` : null}
		</div>
		<div class="well small muted">This pi is running without the hub extension loaded. Run <code>/reload</code> in that pane (or restart it) to connect it.</div>
		<div class="tiny faint mono ellipsis" title=${proc.cwd ?? ""}>${proc.cwd ?? ""}</div>
	</div>`;
}

function TimelineIcon({ event }: { event: SessionEvent }): VNode {
	if (event.kind !== "test") return html`<span>${TL_ICONS[event.kind] ?? "•"}</span>`;
	const failed = /failed|error/i.test(String(event.text ?? "").replace(/\b0 (?:failed|errors?)\b/gi, ""));
	return html`<span style=${`color:${failed ? "var(--bad)" : "var(--ok)"}`}>${failed ? "✗" : "✓"}</span>`;
}

function Timeline({ sessionId }: { sessionId: string }): VNode {
	const state = useStore();
	const [filter, setFilter] = useState("all");
	useEffect(() => {
		loadEvents(sessionId);
	}, [sessionId]);
	const events = state.events.get(sessionId) ?? [];
	const groups: Record<string, string[] | null> = { all: null, talk: ["agent_start", "agent_end", "assistant", "message_in", "message_out", "question", "answer", "summary"], tools: ["tool", "tool_error", "review", "changeset", "test"] };
	const shown = events.filter((e) => {
		const kinds = groups[filter];
		return !kinds || kinds.includes(e.kind);
	}).slice(-300).reverse();
	return html`<div class="card">
		<div class="row" style="margin-bottom:10px">
			<h3>Timeline</h3>
			<span class="spacer"></span>
			<div class="segmented">
				${Object.keys(groups).map((g) => html`<button class=${filter === g ? "on" : ""} onClick=${() => setFilter(g)}>${g}</button>`)}
			</div>
		</div>
		<div class="timeline" style="max-height:620px;overflow:auto">
			${shown.length
				? shown.map(
						(e) => html`<div class=${`tl-item ${e.kind}`}>
							<span class="tl-time">${clock(e.at)}</span>
							<${TimelineIcon} event=${e} />
							<span class="tl-text">
								${e.toolName ? html`<b style="color:var(--ink)">${e.toolName}</b> ` : null}${e.text}
								${e.reviewId ? html` <a href=${`#/review/${e.reviewId}`}>open</a>` : null}
								${e.changesetId ? html` <a href=${`#/changeset/${e.changesetId}`}>open</a>` : null}
								${e.testRunId ? html` <a href=${`#/tests/${e.testRunId}`}>open</a>` : null}
							</span>
						</div>`,
					)
				: html`<div class="small faint">No events yet.</div>`}
		</div>
	</div>`;
}

function Controls({ session }: { session: Session }): VNode {
	const [text, setText] = useState("");
	const [mode, setMode] = useState("steer");
	const [renaming, setRenaming] = useState(false);
	const [name, setName] = useState(baseName(session));
	const [note, setNote] = useState("");
	const id = encodeURIComponent(session.id);
	const send = async () => {
		if (!text.trim()) return;
		const { delivered } = await api<{ delivered: boolean }>("POST", `/api/sessions/${id}/message`, { text, deliverAs: mode });
		setText("");
		setNote(delivered ? "Delivered ✓" : "Agent offline — not delivered");
		setTimeout(() => setNote(""), 2500);
	};
	return html`<div class="card glossy col" style="gap:12px">
		<div class="row">
			<h3>Talk to ${sessionName(session)}</h3>
			<span class="spacer"></span>
			<div class="segmented">
				<button class=${mode === "steer" ? "on" : ""} onClick=${() => setMode("steer")} title="Delivered after the current tool calls">steer</button>
				<button class=${mode === "followUp" ? "on" : ""} onClick=${() => setMode("followUp")} title="Delivered when the agent finishes">follow-up</button>
			</div>
		</div>
		<textarea
			class="input"
			rows="3"
			placeholder="Message the agent (Ctrl+Enter to send)…"
			value=${text}
			onInput=${(e: Event) => setText(valueOf(e))}
			onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && send()}
		></textarea>
		<div class="row wrap">
			<button class="btn primary" disabled=${!session.online || !text.trim()} onClick=${send}>Send</button>
			<span class="small muted">${note}</span>
			<span class="spacer"></span>
			<button class="btn sm" disabled=${!session.online} onClick=${() => api("POST", `/api/sessions/${id}/focus`)}>⤢ Jump to pane</button>
			<button class="btn sm" disabled=${!session.online} onClick=${() => api("POST", `/api/sessions/${id}/summarize`)}>✦ Summarize</button>
			<button class="btn sm bad" disabled=${!session.online || session.status !== "working"} onClick=${() => api("POST", `/api/sessions/${id}/abort`)}>■ Stop</button>
		</div>
		<div class="row wrap" style="gap:16px">
			<${ReviewModeToggle} session=${session} />
			<${ModelPicker} session=${session} />
		</div>
		<${UsageByModel} session=${session} />
		<div class="row wrap" style="gap:16px">
			<${TrustControl} session=${session} />
			<span class="spacer"></span>
			${renaming
				? html`<div class="row">
						<input class="input" style="width:180px;padding:6px 10px" value=${name} onInput=${(e: Event) => setName(valueOf(e))} onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && (api("POST", `/api/sessions/${id}/rename`, { name }), setRenaming(false))} />
						<button class="btn sm" onClick=${() => (api("POST", `/api/sessions/${id}/rename`, { name }), setRenaming(false))}>Save</button>
					</div>`
				: html`<button class="btn sm ghost" onClick=${() => setRenaming(true)}>✎ Rename</button>`}
		</div>
	</div>`;
}

export function AgentDetail({ id }: { id: string }): VNode {
	const state = useStore();
	useTick(5000);
	const session = sessionOf(id);
	if (!session) return html`<div class="page"><${Empty} title="Unknown agent">It may have been forgotten.<//></div>`;
	const reviews = sorted(state.reviews).filter((r) => r.sessionId === id).slice(0, 12);
	const tests = sorted(state.testRuns).filter((r) => r.sessionId === id).slice(0, 6);
	const results = sorted(state.results).filter((r) => r.sessionId === id).slice(0, 5);
	const pct = contextPercent(session);
	return html`<div class="page" style=${`--c:${colorOf(session)}`}>
		<div class="page-head">
			<button class="btn sm ghost" onClick=${() => navigate("#/agents")}>← Agents</button>
			<${MonoBadge} session=${session} large=${true} />
			<div>
				<h1 class="page-title">${sessionName(session)}</h1>
				<div class="page-sub mono">${session.cwd}${session.branch ? ` @ ${session.branch}` : ""}</div>
			</div>
			<${Status} value=${session.online ? session.status : "offline"} />
			<span class="spacer"></span>
			<div class="stats" style="min-width:420px">
				<${Stat} value=${money(session.usage?.cost)} label="cost" />
				<${Stat} value=${session.turns ?? 0} label="turns" />
				<${Stat} value=${pct !== undefined ? `${pct}%` : "–"} label="context" />
				<${Stat} value=${(session.filesTouched ?? []).length} label="files" />
			</div>
		</div>
		<div class="split" style="grid-template-columns:minmax(0,1fr) 420px">
			<div class="col" style="gap:18px;min-width:0">
				${session.currentPrompt ? html`<div class="card"><div class="small faint" style="margin-bottom:6px">Current task</div><div>${session.currentPrompt}</div></div>` : null}
				<${SessionChanges} sessionId=${id} />
				<${Timeline} sessionId=${id} />
			</div>
			<div class="col" style="gap:18px">
				<${Controls} session=${session} />
				${session.summary?.text
					? html`<div class="card"><div class="row small faint" style="margin-bottom:6px">✦ Summary <span class="spacer"></span>${timeAgo(session.summary.at)}</div><${Markdown} text=${session.summary.text} /></div>`
					: null}
				${session.progress?.steps?.length ? html`<div class="card"><${Progress} session=${session} limit=${30} /></div>` : null}
				<div class="card">
					<h3 style="margin-bottom:10px">Reviews</h3>
					${reviews.length
						? reviews.map(
								(r) => html`<a class="list-row" href=${`#/review/${r.id}`}>
									<span class="ellipsis small" style="flex:1">${r.path}</span>
									${r.auto ? html`<span class="pill">auto</span>` : null}
									<${Status} value=${r.status} />
									<span class="tiny faint">${timeAgo(r.createdAt)}</span>
								</a>`,
							)
						: html`<div class="small faint">No reviews yet.</div>`}
				</div>
				<div class="card">
					<div class="row" style="margin-bottom:10px">
						<h3>Tests</h3>
						<span class="spacer"></span>
						<button class="btn sm" onClick=${async () => {
							const { id: runId } = await api<{ id: string }>("POST", "/api/tests/run", { sessionId: id });
							navigate(`#/tests/${runId}`);
						}}>▶ Run tests</button>
					</div>
					${tests.length
						? tests.map(
								(t) => html`<a class="list-row" href=${`#/tests/${t.id}`}>
									<span class="mono ellipsis" style="flex:1">${t.command}</span>
									<span class="tiny"><span style="color:var(--ok)">${t.summary?.passed ?? 0}✓</span> <span style="color:var(--bad)">${t.summary?.failed ?? 0}✗</span></span>
									<${Status} value=${t.status} />
								</a>`,
							)
						: html`<div class="small faint">No test runs yet.</div>`}
				</div>
				${results.length
					? html`<div class="card">
							<h3 style="margin-bottom:10px">Results</h3>
							${results.map(
								(r) => html`<a class="list-row" href=${`#/results/${r.id}`}>
									<span class="ellipsis small" style="flex:1">${r.prompt || r.text}</span>
									<span class="tiny faint">${timeAgo(r.createdAt)}</span>
								</a>`,
							)}
						</div>`
					: null}
			</div>
		</div>
	</div>`;
}

export function recentCwds(state: DashboardState): string[] {
	return [...new Set(sorted(state.sessions, "lastSeen").map((s) => s.cwd).filter((cwd): cwd is string => Boolean(cwd)))].slice(0, 8);
}

export function SpawnDialog({ onClose, task }: { onClose: () => void; task?: Task }): VNode {
	const state = useStore();
	const recent = recentCwds(state);
	const [cwd, setCwd] = useState(recent[0] ?? "");
	const [prompt, setPrompt] = useState("");
	const [name, setName] = useState("");
	const [worktree, setWorktree] = useState(true);
	const [model, setModel] = useState("");
	const [mode, setMode] = useState("gate");
	const [autoApprove, setAutoApprove] = useState(false);
	const [result, setResult] = useState<SpawnResult | null>(null);
	const [busy, setBusy] = useState(false);
	const spawn = async () => {
		setBusy(true);
		setResult(null);
		try {
			const res = await api<SpawnResult>("POST", "/api/spawn", {
				cwd: cwd.trim(),
				prompt,
				name,
				worktree,
				model: model.trim() || undefined,
				trust: autoApprove ? "auto" : "review",
				mode,
				taskId: task?.id,
			});
			setResult({ ...res, error: res.ok ? undefined : `Launch failed (${res.via}).` });
		} catch (error) {
			setResult({ error: errorText(error) });
		} finally {
			setBusy(false);
		}
	};
	const launched = result?.ok;
	return html`<div class="col" style="gap:14px">
		<div>
			<h2>${task ? "Spawn agent for task" : "New agent"}</h2>
			${task ? html`<div class="small muted ellipsis" style="margin-top:4px">${task.title || "(untitled)"}</div>` : null}
		</div>
		<label class="field">Working directory
			<input class="input mono" value=${cwd} onInput=${(e: Event) => setCwd(valueOf(e))} placeholder="/absolute/path/to/repo" list="recent-cwds" />
			<datalist id="recent-cwds">${recent.map((c) => html`<option value=${c} />`)}</datalist>
		</label>
		<div class="row" style="gap:12px;align-items:flex-start">
			<label class="field" style="flex:1">Window name (optional)<input class="input" value=${name} onInput=${(e: Event) => setName(valueOf(e))} placeholder=${task?.title || "e.g. listener-fix"} /></label>
			<label class="field" style="flex:1.3">Model<input class="input mono" list="spawn-models" value=${model} onInput=${(e: Event) => setModel(valueOf(e))} placeholder=${task?.model || state.config?.models?.default || "the agent's default"} /><datalist id="spawn-models">${knownModels([...state.sessions.values()]).map((m) => html`<option value=${m.id}>${m.name}</option>`)}</datalist></label>
		</div>
		<label class="field">First prompt (optional)<textarea class="input" rows="4" value=${prompt} onInput=${(e: Event) => setPrompt(valueOf(e))} placeholder=${task ? "Leave empty to have the hub brief the agent from the task." : "What should this agent do?"}></textarea></label>
		<div class="well spawn-options">
			<${Switch} on=${worktree} onChange=${setWorktree} label="Isolate in a git worktree" />
			<div class="tiny faint spawn-hint">Creates a fresh branch and checkout next to the repo so this agent can't collide with others.</div>
			<div class="row" style="gap:10px">
				<span class="small">Review</span>
				<div class="segmented">
					${REVIEW_MODES.map((m) => html`<button class=${mode === m.mode ? "on" : ""} title=${m.title} onClick=${() => setMode(m.mode)}>${m.label}</button>`)}
				</div>
			</div>
			<${Switch} on=${autoApprove} onChange=${setAutoApprove} label="Auto-approve this agent's changes" />
		</div>
		<div class="small muted">Opens a new tmux window when tmux is running, otherwise a new terminal window (Ghostty / Windows Terminal / your Linux terminal).</div>
		${result?.error ? html`<div class="well small spawn-result bad">${result.error}</div>` : null}
		${launched
			? html`<div class="well small spawn-result ok">
					<div>Launched via ${result.via}. It will appear here once pi connects.</div>
					${result.branch ? html`<div class="row" style="gap:8px;margin-top:6px"><span class="faint">branch</span><span class="branch">${result.branch}</span></div>` : null}
					${result.cwd ? html`<div class="row" style="gap:8px;margin-top:4px;min-width:0"><span class="faint">${result.branch ? "worktree" : "cwd"}</span><span class="mono tiny ellipsis" title=${result.cwd}>${result.cwd}</span></div>` : null}
				</div>`
			: null}
		<div class="row">
			<span class="spacer"></span>
			${launched
				? html`<button class="btn primary" onClick=${onClose}>Done</button>`
				: html`<button class="btn ghost" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !cwd.trim()} onClick=${spawn}>${busy ? "Launching…" : "Launch"}</button>`}
		</div>
	</div>`;
}

export function BroadcastDialog({ onClose }: { onClose: () => void }): VNode {
	const state = useStore();
	const [text, setText] = useState("");
	const [mode, setMode] = useState("followUp");
	const online = [...state.sessions.values()].filter((s) => s.online);
	const send = async () => {
		await api("POST", "/api/broadcast", { text, deliverAs: mode });
		onClose();
	};
	return html`<div class="col" style="gap:14px">
		<h2>Broadcast</h2>
		<div class="row wrap">${online.map((s) => html`<${SessionChip} session=${s} static=${true} />`)}</div>
		<textarea class="input" rows="4" value=${text} onInput=${(e: Event) => setText(valueOf(e))} placeholder="Message every online agent…"></textarea>
		<div class="row">
			<div class="segmented">
				<button class=${mode === "steer" ? "on" : ""} onClick=${() => setMode("steer")}>steer</button>
				<button class=${mode === "followUp" ? "on" : ""} onClick=${() => setMode("followUp")}>follow-up</button>
			</div>
			<span class="spacer"></span>
			<button class="btn ghost" onClick=${onClose}>Cancel</button>
			<button class="btn primary" disabled=${!text.trim() || !online.length} onClick=${send}>Send to ${online.length}</button>
		</div>
	</div>`;
}
