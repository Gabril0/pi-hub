import { type VNode, html, useEffect, useMemo, useRef, useState } from "../vendor/preact-htm.js";
import type { Task, TaskNote } from "../../hub/types.ts";
import type { LearnedEntry } from "../../hub/knowledge.ts";
import type { DashboardState } from "../lib/store.ts";

interface TaskWorkData {
	reviews: { id: string; path: string; status: string; evidence?: string }[];
	changesets: { id: string; title: string; kind: string; status: string; files: number }[];
	testRuns: { id: string; command: string; status: string; source?: string; summary?: { passed: number; failed: number } }[];
	prs: { id: string; number: number; title: string; state: string; checksState?: string }[];
}

interface WorkRow {
	key: string;
	kind: string;
	href: string;
	text: string;
	status: string;
	extra?: string;
}

interface Point {
	x: number;
	y: number;
}

type Tasks = Map<string, Task>;
import { TweenText } from "../lib/motion.ts";
import { api, sessionOf, sorted, useStore } from "../lib/store.ts";
import { Empty, Modal, SessionChip, colorOf, sessionName, timeAgo, useTick, valueOf, errorText } from "../lib/util.ts";
import { SpawnDialog, knownModels } from "./agents.ts";

function learnedCount(state: DashboardState, taskId: string): number {
	let count = 0;
	for (const note of state.notes.values()) if (note.taskId === taskId) count++;
	for (const link of state.graphLinks.values()) if (link.taskId === taskId) count++;
	return count;
}

const WORK_STATUS: Record<string, string> = { approved: "ok", passed: "ok", accepted: "ok", MERGED: "ok", denied: "bad", failed: "bad", reverted: "bad", CLOSED: "bad" };

function TaskWork({ task }: { task: Task }): VNode | null {
	const state = useStore();
	const [work, setWork] = useState<TaskWorkData | null>(null);
	const signal = [
		...[...state.reviews.values()].filter((item) => item.taskId === task.id).map((item) => `${item.id}:${item.status}`),
		...[...state.changesets.values()].filter((item) => item.taskId === task.id).map((item) => `${item.id}:${item.status}`),
		...[...state.testRuns.values()].filter((item) => item.taskId === task.id).map((item) => `${item.id}:${item.status}`),
		...[...state.prs.values()].filter((item) => item.taskId === task.id).map((item) => `${item.id}:${item.state}`),
	].join(",");
	useEffect(() => {
		let alive = true;
		api<TaskWorkData>("GET", `/api/tasks/${encodeURIComponent(task.id)}/work`)
			.then((data) => {
				if (alive) setWork(data);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [task.id, signal]);
	if (!work) return null;
	const rows: WorkRow[] = [
		...work.prs.map((p) => ({ key: p.id, kind: "PR", href: "#/prs", text: `#${p.number} ${p.title}`, status: p.state === "MERGED" ? "MERGED" : p.checksState ?? p.state })),
		...work.reviews.map((r) => ({ key: r.id, kind: "diff", href: `#/review/${r.id}`, text: r.path, status: r.status, extra: r.evidence ? `tests ${r.evidence}` : "" })),
		...work.changesets.map((c) => ({ key: c.id, kind: c.kind === "turn" ? "turn" : "bash", href: `#/changeset/${c.id}`, text: c.title || `${c.files} files`, status: c.status })),
		...work.testRuns.filter((t) => t.source !== "sandbox").map((t) => ({ key: t.id, kind: "tests", href: `#/tests/${t.id}`, text: t.command, status: t.status, extra: t.summary ? `${t.summary.passed}✓ ${t.summary.failed}✗` : "" })),
	];
	return html`<div class="col" style="gap:6px">
		<span class="small muted">Work on this task</span>
		${rows.length
			? html`<div class="col task-work" style="gap:2px">
					${rows.map((row: WorkRow) => html`<a class="row task-work-row" key=${row.key} href=${row.href}><span class="pill">${row.kind}</span><span class="ellipsis mono tiny" style="flex:1">${row.text}</span>${row.extra ? html`<span class="tiny faint">${row.extra}</span>` : null}<span class=${`pill ${WORK_STATUS[row.status] ?? ""}`}>${String(row.status ?? "").toLowerCase()}</span></a>`)}
				</div>`
			: html`<div class="tiny faint">Diffs, changesets, test runs and PRs made while an agent owns this task show up here.</div>`}
	</div>`;
}

function TaskKnowledge({ task }: { task: Task }): VNode {
	const state = useStore();
	const count = learnedCount(state, task.id);
	const [items, setItems] = useState<LearnedEntry[]>([]);
	useEffect(() => {
		let alive = true;
		api<{ items?: LearnedEntry[] }>("GET", `/api/tasks/${encodeURIComponent(task.id)}/knowledge`)
			.then((data) => {
				if (alive) setItems(data.items ?? []);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [task.id, count]);
	return html`<div class="col" style="gap:6px">
		<span class="small muted">On the knowledge graph</span>
		${items.length
			? html`<div class="col" style="gap:4px">
					${items.map(
						(item: LearnedEntry) => html`<a class="well small task-learned" key=${item.id} href=${`#/graph/${encodeURIComponent(item.target)}`} title="Open on the graph">
							<div class="row tiny faint"><span class="pill">${item.kind === "link" ? "↔ link" : "✎ note"}</span><span class="mono ellipsis">${item.where}</span><span class="spacer"></span><span>${item.byName ?? ""}</span></div>
							<div class="task-learned-text">${item.text}</div>
						</a>`,
					)}
				</div>`
			: html`<div class="tiny faint">Nothing yet. When an agent finishes this task it records what it learned here, and it shows up on the graph.</div>`}
	</div>`;
}

const COLUMNS = [
	{ status: "todo", label: "To do", icon: "○" },
	{ status: "doing", label: "Doing", icon: "◐" },
	{ status: "review", label: "Review", icon: "◧" },
	{ status: "blocked", label: "Blocked", icon: "⛔" },
	{ status: "done", label: "Done", icon: "✓" },
];

const STATUS_COLOR: Record<string, string> = {
	todo: "var(--ink-faint)",
	doing: "var(--vfd)",
	review: "var(--warn)",
	blocked: "var(--bad)",
	done: "var(--ok)",
};

const NODE_WIDTH = 240;
const NODE_HEIGHT = 56;
const COLUMN_GAP = 90;
const ROW_GAP = 20;
const PADDING = 24;

function patchTask(id: string, body: Partial<Task> & { note?: string; by?: string }): Promise<unknown> {
	return api("PATCH", `/api/tasks/${encodeURIComponent(id)}`, body).catch((error: unknown) => alert(errorText(error)));
}

function TaskCard({ task, tasks, onOpen, onDragState }: { task: Task; tasks: Tasks; onOpen: (id: string) => void; onDragState: (id: string | null) => void }): VNode {
	const owner = task.owner ? sessionOf(task.owner) : null;
	const deps = (task.deps ?? []).filter((d) => tasks.has(d));
	const openDeps = deps.filter((d) => tasks.get(d)?.status !== "done").length;
	const learned = learnedCount(useStore(), task.id);
	return html`<div
		class="card task-card"
		data-m=${`task-${task.id}`}
		style=${`--c:${owner ? colorOf(owner) : "var(--line-strong)"}`}
		draggable="true"
		onDragStart=${(e: DragEvent) => {
			e.dataTransfer?.setData("text/plain", task.id);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
			onDragState(task.id);
		}}
		onDragEnd=${() => onDragState(null)}
		onClick=${() => onOpen(task.id)}
	>
		<div class="accent-bar"></div>
		<div class="task-title">${task.title || "(untitled)"}</div>
		${task.status === "review" && task.waitingFor
			? html`<div class="row task-waiting tiny" onClick=${(e: MouseEvent) => e.stopPropagation()}><span class="faint ellipsis" title=${task.waitingFor}>Agent says done · ${task.waitingFor}</span><button class="btn sm ok" onClick=${() => patchTask(task.id, { status: "done" })}>✓ Accept</button></div>`
			: null}
		${task.description ? html`<div class="tiny muted task-desc">${task.description}</div>` : null}
		<div class="row wrap tiny" style="margin-top:8px">
			${task.owner ? html`<${SessionChip} id=${task.owner} static=${true} />` : html`<span class="pill">unassigned</span>`}
			<span class="spacer"></span>
			${deps.length ? html`<span class=${`pill ${openDeps ? "" : "ok"}`} title=${`${deps.length} dependenc${deps.length === 1 ? "y" : "ies"}, ${deps.length - openDeps} done`}>⇠ ${deps.length - openDeps}/${deps.length}</span>` : null}
			${task.notes?.length ? html`<span class="pill" title="notes">✎ ${task.notes.length}</span>` : null}
			${task.model ? html`<span class="pill" title=${`Agents on this task use ${task.model}`}>◆ ${task.model.split("/").pop()}</span>` : null}
			${task.worktree ? html`<span class="pill" title=${task.worktree.path}>⑂ worktree</span>` : null}
			${learned ? html`<span class="pill accent" title=${`${learned} item${learned === 1 ? "" : "s"} recorded on the knowledge graph`}>◎ ${learned}</span>` : null}
		</div>
	</div>`;
}

const ACTIVE_STATUSES = new Set(["doing", "review", "done"]);

function Board({ tasks, onOpen }: { tasks: Tasks; onOpen: (id: string) => void }): VNode {
	const [dragging, setDragging] = useState<string | null>(null);
	const [over, setOver] = useState<string | null>(null);
	const [warning, setWarning] = useState<string | null>(null);
	const warningTimer = useRef<ReturnType<typeof setTimeout>>();
	useEffect(() => () => clearTimeout(warningTimer.current), []);
	const warn = (text: string): void => {
		setWarning(text);
		clearTimeout(warningTimer.current);
		warningTimer.current = setTimeout(() => setWarning(null), 5000);
	};
	const list = sorted(tasks, "createdAt", false);
	const drop = (e: DragEvent, status: Task["status"]): void => {
		e.preventDefault();
		const id = e.dataTransfer?.getData("text/plain") || dragging;
		if (!id) return;
		setOver(null);
		setDragging(null);
		const task = tasks.get(id);
		if (!task || task.status === status) return;
		patchTask(id, { status });
		const blockers = (task.deps ?? []).map((d) => tasks.get(d)).filter((d): d is Task => Boolean(d) && d?.status !== "done");
		if (ACTIVE_STATUSES.has(status) && blockers.length) {
			warn(`“${task.title || "(untitled)"}” moved to ${status}, but it is blocked by ${blockers.map((d) => `“${d.title || "(untitled)"}”`).join(", ")}.`);
		}
	};
	return html`${warning ? html`<div class="task-flash" role="status">⚠ ${warning}</div>` : null}<div class="kanban">
		${COLUMNS.map((column) => {
			const items = list.filter((t) => (t.status ?? "todo") === column.status);
			return html`<div
				class=${`kanban-col ${over === column.status ? "drop" : ""}`}
				style=${`--c:${STATUS_COLOR[column.status]}`}
				onDragOver=${(e: DragEvent) => {
					e.preventDefault();
					if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
					if (over !== column.status) setOver(column.status);
				}}
				onDragLeave=${(e: DragEvent) => !(e.currentTarget instanceof Node && e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) && setOver(null)}
				onDrop=${(e: DragEvent) => drop(e, column.status as Task["status"])}
			>
				<div class="kanban-head">
					<span class="dot" style=${`--c:${STATUS_COLOR[column.status]}`}></span>
					<span>${column.label}</span>
					<span class="spacer"></span>
					<span class="pill"><${TweenText} value=${items.length} /></span>
				</div>
				<div class="col" style="gap:10px">
					${items.map((task: Task) => html`<${TaskCard} key=${task.id} task=${task} tasks=${tasks} onOpen=${onOpen} onDragState=${setDragging} />`)}
					${items.length ? null : html`<div class="tiny faint kanban-empty">Drop tasks here</div>`}
				</div>
			</div>`;
		})}
	</div>`;
}

function layoutGraph(tasks: Tasks): { positions: Map<string, Point>; edges: { from: string; to: string; cyclic: boolean }[]; width: number; height: number } {
	const memo = new Map<string, number>();
	const visiting = new Set<string>();
	const depth = (id: string): number => {
		const known = memo.get(id);
		if (known !== undefined) return known;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let value = 0;
		for (const dep of tasks.get(id)?.deps ?? []) {
			if (tasks.has(dep) && dep !== id) value = Math.max(value, depth(dep) + 1);
		}
		visiting.delete(id);
		memo.set(id, value);
		return value;
	};
	for (const id of tasks.keys()) depth(id);

	const buckets: Task[][] = [];
	for (const task of sorted(tasks, "createdAt", false)) {
		const layer = memo.get(task.id) ?? 0;
		(buckets[layer] ??= []).push(task);
	}
	const layers = buckets.filter(Boolean);
	const positions = new Map<string, Point>();
	layers.forEach((layer, index) => {
		if (index > 0) {
			const center = (task: Task): number => {
				const ys = (task.deps ?? []).map((d) => positions.get(d)?.y).filter((y): y is number => y != null);
				return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Number.MAX_SAFE_INTEGER;
			};
			layer.sort((a, b) => center(a) - center(b));
		}
		layer.forEach((task, row) => {
			positions.set(task.id, { x: PADDING + index * (NODE_WIDTH + COLUMN_GAP), y: PADDING + row * (NODE_HEIGHT + ROW_GAP) });
		});
	});

	const edges: { from: string; to: string; cyclic: boolean }[] = [];
	for (const task of tasks.values()) {
		for (const dep of task.deps ?? []) {
			if (!tasks.has(dep) || dep === task.id) continue;
			edges.push({ from: dep, to: task.id, cyclic: (memo.get(dep) ?? 0) >= (memo.get(task.id) ?? 0) });
		}
	}
	const tallest = Math.max(1, ...layers.map((l) => l.length));
	return {
		positions,
		edges,
		width: PADDING * 2 + layers.length * NODE_WIDTH + Math.max(0, layers.length - 1) * COLUMN_GAP,
		height: PADDING * 2 + tallest * NODE_HEIGHT + (tallest - 1) * ROW_GAP,
	};
}

function edgePath(from: Point, to: Point, cyclic: boolean): string {
	if (cyclic) {
		const x1 = from.x + NODE_WIDTH / 2;
		const y1 = from.y + NODE_HEIGHT;
		const x2 = to.x + NODE_WIDTH / 2;
		const y2 = to.y + NODE_HEIGHT;
		const dip = Math.max(y1, y2) + 40;
		return `M ${x1} ${y1} C ${x1} ${dip}, ${x2} ${dip}, ${x2} ${y2 + 6}`;
	}
	const x1 = from.x + NODE_WIDTH;
	const y1 = from.y + NODE_HEIGHT / 2;
	const x2 = to.x - 6;
	const y2 = to.y + NODE_HEIGHT / 2;
	const bend = Math.max(30, (x2 - x1) / 2);
	return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}

function truncate(text: string | undefined, max: number): string {
	const value = String(text ?? "");
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function Graph({ tasks, onOpen }: { tasks: Tasks; onOpen: (id: string) => void }): VNode {
	const { positions, edges, width, height } = useMemo(() => layoutGraph(tasks), [tasks, [...tasks.values()].map((t) => `${t.id}:${t.status}:${(t.deps ?? []).join(",")}`).join("|")]);
	const hasCycle = edges.some((e) => e.cyclic);
	return html`<div class="card graph-card">
		<div class="row wrap tiny muted" style="margin-bottom:10px">
			${COLUMNS.map((c: { status: string; label: string }) => html`<span class="row" style="gap:5px"><span class="legend-swatch" style=${`background:${STATUS_COLOR[c.status]}`}></span>${c.label}</span>`)}
			<span class="spacer"></span>
			<span class="faint">outline = owner · arrow = dependency → dependent</span>
			${hasCycle ? html`<span class="pill bad">cycle detected</span>` : null}
		</div>
		<div class="graph-wrap">
			<svg width=${width} height=${height + 50} viewBox=${`0 0 ${width} ${height + 50}`} class="task-graph">
				<defs>
					<marker id="task-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
						<path d="M 0 0 L 10 5 L 0 10 z" fill="var(--ink-soft)" />
					</marker>
					<marker id="task-arrow-bad" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
						<path d="M 0 0 L 10 5 L 0 10 z" fill="var(--bad)" />
					</marker>
				</defs>
				${edges.map((edge) => {
					const from = positions.get(edge.from);
					const to = positions.get(edge.to);
					if (!from || !to) return null;
					const done = tasks.get(edge.from)?.status === "done";
					return html`<path
						d=${edgePath(from, to, edge.cyclic)}
						fill="none"
						stroke=${edge.cyclic ? "var(--bad)" : done ? "var(--ok)" : "var(--ink-soft)"}
						stroke-opacity=${done ? 0.55 : 0.8}
						stroke-width="2"
						stroke-dasharray=${edge.cyclic ? "5 4" : null}
						marker-end=${edge.cyclic ? "url(#task-arrow-bad)" : "url(#task-arrow)"}
					/>`;
				})}
				${[...tasks.values()].map((task) => {
					const pos = positions.get(task.id);
					if (!pos) return null;
					const owner = task.owner ? sessionOf(task.owner) : null;
					const status = task.status ?? "todo";
					return html`<g class="graph-node" transform=${`translate(${pos.x} ${pos.y})`} onClick=${() => onOpen(task.id)}>
						<title>${`${task.title}\n${status}${owner ? ` · ${sessionName(owner)}` : ""}`}</title>
						<rect width=${NODE_WIDTH} height=${NODE_HEIGHT} rx="7" fill="#232321" stroke="var(--line-strong)" stroke-width="1" />${owner ? html`<circle cx=${NODE_WIDTH - 14} cy="14" r="4" fill=${colorOf(owner)} />` : null}
						<rect x="0" y="0" width="6" height=${NODE_HEIGHT} rx="2" fill=${STATUS_COLOR[status] ?? "var(--ink-faint)"} />
						<text x="18" y="23" fill="var(--ink)" font-size="13" font-weight="500">${truncate(task.title || "(untitled)", 28)}</text>
						<text x="18" y="42" fill="var(--ink-soft)" font-size="11">${status}${owner ? ` · ${truncate(sessionName(owner), 16)}` : ""}</text>
					</g>`;
				})}
			</svg>
		</div>
	</div>`;
}

function TaskEditor({ task, tasks, onClose }: { task: Task | null; tasks: Tasks; onClose: () => void }): VNode {
	const state = useStore();
	const isNew = !task;
	const sessions = sorted(state.sessions, "createdAt", false);
	const [title, setTitle] = useState(task?.title ?? "");
	const [description, setDescription] = useState(task?.description ?? "");
	const [owner, setOwner] = useState(task?.owner ?? "");
	const [status, setStatus] = useState(task?.status ?? "todo");
	const [model, setModel] = useState(task?.model ?? "");
	const [deps, setDeps] = useState(() => new Set<string>(task?.deps ?? []));
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [spawning, setSpawning] = useState(false);
	const candidates = sorted(tasks, "createdAt", false).filter((t) => t.id !== task?.id);

	const toggleDep = (id: string): void =>
		setDeps((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const save = async () => {
		if (!title.trim()) return;
		setBusy(true);
		try {
			const body = { title: title.trim(), description, owner: owner || null, deps: [...deps].filter((d) => tasks.has(d)), model: model.trim() || undefined };
			if (isNew) await api("POST", "/api/tasks", { ...body, owner: owner || undefined, status });
			else await api("PATCH", `/api/tasks/${encodeURIComponent(task.id)}`, { ...body, status });
			onClose();
		} catch (error) {
			alert(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	const addNote = async () => {
		if (!note.trim() || !task) return;
		await patchTask(task.id, { note: note.trim(), by: "human" });
		setNote("");
	};

	const remove = async () => {
		if (!task || !confirm(`Delete task "${task.title}"?`)) return;
		await api("DELETE", `/api/tasks/${encodeURIComponent(task.id)}`).catch((error: unknown) => alert(errorText(error)));
		onClose();
	};

	const live = task ? (state.tasks.get(task.id) ?? task) : null;

	if (spawning && live) return html`<${SpawnDialog} task=${live} onClose=${() => setSpawning(false)} />`;

	return html`<div class="col" style="gap:14px">
		<div class="row">
			<h2>${isNew ? "New task" : "Edit task"}</h2>
			<span class="spacer"></span>
			${live ? html`<span class="tiny faint">created ${timeAgo(live.createdAt)} ago</span>` : null}
		</div>
		<label class="field">
			Title
			<input class="input" value=${title} onInput=${(e: Event) => setTitle(valueOf(e))} placeholder="What needs doing?" />
		</label>
		<label class="field">
			Description
			<textarea class="input" value=${description} onInput=${(e: Event) => setDescription(valueOf(e))} placeholder="Context, acceptance criteria…"></textarea>
		</label>
		<label class="field">
			Model for agents on this task
			<input class="input mono" list="task-models" value=${model} onInput=${(e: Event) => setModel(valueOf(e))} placeholder=${state.config?.models?.default ? `default: ${state.config.models.default}` : "each agent's own model"} />
			<datalist id="task-models">${knownModels([...state.sessions.values()]).map((m) => html`<option value=${m.id}>${m.name}</option>`)}</datalist>
		</label>
		<div class="row" style="gap:12px;align-items:flex-start">
			<label class="field" style="flex:1">
				Owner
				<select class="input" value=${owner} onChange=${(e: Event) => setOwner(valueOf(e))}>
					<option value="">unassigned</option>
					${sessions.map((s) => html`<option value=${s.id}>${sessionName(s)}${s.online ? "" : " (offline)"}</option>`)}
				</select>
			</label>
			<label class="field" style="flex:1">
				Status
				<select class="input" value=${status} onChange=${(e: Event) => setStatus(valueOf(e) as Task["status"])}>
					${COLUMNS.map((c) => html`<option value=${c.status}>${c.label}</option>`)}
				</select>
			</label>
		</div>
		<div class="col" style="gap:6px">
			<span class="small muted">Depends on</span>
			${candidates.length
				? html`<div class="well dep-picker">
						${candidates.map(
							(t: Task) => html`<label class="row small dep-option">
								<input type="checkbox" checked=${deps.has(t.id)} onChange=${() => toggleDep(t.id)} />
								<span class="dot" style=${`--c:${STATUS_COLOR[t.status ?? "todo"]};width:8px;height:8px`}></span>
								<span class="ellipsis" style="flex:1">${t.title || "(untitled)"}</span>
								<span class="tiny faint">${t.status}</span>
							</label>`,
						)}
					</div>`
				: html`<div class="tiny faint">No other tasks yet.</div>`}
		</div>
		${live
			? html`<div class="col" style="gap:6px">
					<span class="small muted">Notes</span>
					<div class="col" style="gap:6px">
						${(live.notes ?? []).map(
							(n: TaskNote) => html`<div class="well small" style="padding:8px 12px">
								<div class="row tiny faint">
									${n.by && n.by !== "human" && sessionOf(n.by) ? html`<${SessionChip} id=${n.by} static=${true} />` : html`<span>${n.by === "human" ? "you" : (n.by ?? "")}</span>`}
									<span class="spacer"></span>
									<span>${timeAgo(n.at)}</span>
								</div>
								<div style="white-space:pre-wrap;margin-top:4px">${n.text}</div>
							</div>`,
						)}
						<div class="row">
							<input class="input" value=${note} placeholder="Add a note…" onInput=${(e: Event) => setNote(valueOf(e))} onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && addNote()} />
							<button class="btn" disabled=${!note.trim()} onClick=${addNote}>Add</button>
						</div>
					</div>
				</div>`
			: null}
		${live ? html`<${TaskWork} task=${live} />` : null}
		${live ? html`<${TaskKnowledge} task=${live} />` : null}
		${live?.worktree
			? html`<div class="row well small" style="padding:8px 12px;gap:10px">
					<span class="ellipsis mono tiny" style="flex:1" title=${live.worktree.path}>⑂ ${live.worktree.branch ?? ""} · ${live.worktree.path}</span>
					<button class="btn sm" title="git worktree remove, then delete the branch if it is merged" onClick=${() => api<{ branchError?: string }>("POST", `/api/tasks/${encodeURIComponent(live.id)}/worktree/remove`).then((r) => r.branchError && alert(`Worktree removed. Branch kept: ${r.branchError}`)).catch((error: unknown) => alert(errorText(error)))}>Remove worktree</button>
				</div>`
			: null}
		<div class="row">
			${live ? html`<button class="btn bad" onClick=${remove}>Delete</button>` : null}
			${live ? html`<button class="btn" title="Launch a new pi agent briefed on this task" onClick=${() => setSpawning(true)}>Spawn agent for this task</button>` : null}
			<span class="spacer"></span>
			<button class="btn ghost" onClick=${onClose}>Cancel</button>
			<button class="btn primary" disabled=${busy || !title.trim()} onClick=${save}>${isNew ? "Create" : "Save"}</button>
		</div>
	</div>`;
}

export function TasksView() {
	const state = useStore();
	useTick(30000);
	const [mode, setMode] = useState("board");
	const [editing, setEditing] = useState<string | null>(null);
	const tasks = state.tasks;
	const all = [...tasks.values()];
	const counts = Object.fromEntries(COLUMNS.map((c) => [c.status, all.filter((t) => (t.status ?? "todo") === c.status).length]));
	const editingTask = editing && editing !== "new" ? tasks.get(editing) : null;

	return html`<div class="page">
		<div class="page-head">
			<div>
				<div class="page-title">Tasks</div>
				<div class="page-sub">${all.length} task${all.length === 1 ? "" : "s"} · ${counts.doing} doing · ${counts.blocked} blocked · ${counts.done} done</div>
			</div>
			<span class="spacer"></span>
			<div class="segmented">
				<button class=${mode === "board" ? "on" : ""} onClick=${() => setMode("board")}>Board</button>
				<button class=${mode === "graph" ? "on" : ""} onClick=${() => setMode("graph")}>Graph</button>
			</div>
			<button class="btn primary" onClick=${() => setEditing("new")}>New task</button>
		</div>
		${all.length
			? mode === "board"
				? html`<${Board} tasks=${tasks} onOpen=${setEditing} />`
				: html`<${Graph} tasks=${tasks} onOpen=${setEditing} />`
			: html`<${Empty} icon="☰" title="No tasks yet">Create a task here, or let agents add them with the hub tools.<//>`}
		${editing && (editing === "new" || editingTask)
			? html`<${Modal} width=${620} onClose=${() => setEditing(null)}><${TaskEditor} key=${editing} task=${editingTask} tasks=${tasks} onClose=${() => setEditing(null)} /><//>`
			: null}
	</div>`;
}
