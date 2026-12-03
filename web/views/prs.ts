import { type ComponentChildren, type VNode, html, useState } from "../vendor/preact-htm.js";
import type { PrLabel, PullRequest, Task } from "../../hub/types.ts";
import type { Filters, Option, TaskGroup as Grouped } from "../lib/prs.ts";
import { api, useStore } from "../lib/store.ts";
import { CI_STATES, DEFAULT_FILTERS, GROUPS, QUICK, REVIEW_STATES, SORTS, STATUSES, activeFilterCount, ageLabel, ageTone, agentsOf, attentionReasons, daysOpen, groupByTask, groupPrs, matchesFilters, prStatus, quickCounts, sortPrs } from "../lib/prs.ts";
import { Chevron, Empty, SessionChip, colorOf, navigate, sessionName, timeAgo, useTick, valueOf } from "../lib/util.ts";

const FILTER_KEY = "pi-hub-pr-filters";
type Pair = [string, string];

const CHECK_ICON: Record<string, string> = { passed: "✓", failed: "✗", pending: "◌", none: "–" };
const CHECK_RANK: Record<string, number> = { failed: 0, pending: 1, passed: 2 };
const NO_CHECKS: Pair = ["", "no checks"];
const NO_REVIEW: Pair = ["", "no review yet"];
const CHECKING: Pair = ["", "checking…"];
const CI_BADGE: Record<string, Pair> = { passed: ["ok", "passing"], failed: ["bad", "failing"], pending: ["warn", "running"], none: NO_CHECKS };
const REVIEW_BADGE: Record<string, Pair> = { APPROVED: ["ok", "approved"], CHANGES_REQUESTED: ["bad", "changes requested"], REVIEW_REQUIRED: ["warn", "needs review"], NONE: NO_REVIEW };
const MERGE_BADGE: Record<string, Pair> = { MERGEABLE: ["ok", "no conflicts"], CONFLICTING: ["bad", "conflicts"], UNKNOWN: CHECKING };

function loadFilters(): Filters {
	try {
		return { ...DEFAULT_FILTERS, ...(JSON.parse(localStorage.getItem(FILTER_KEY) ?? "{}") as Partial<Filters>) };
	} catch {
		return { ...DEFAULT_FILTERS };
	}
}

function saveFilters(filters: Filters): void {
	try {
		localStorage.setItem(FILTER_KEY, JSON.stringify(filters));
	} catch {}
}

function Badge({ name, tone, children, onClick, disabled, title }: { name: string; tone: string; children?: ComponentChildren; onClick?: () => void; disabled?: boolean; title?: string }): VNode {
	const body = html`<span class="pr-badge-k">${name}</span><span class="pr-badge-v">${children}</span>`;
	return onClick
		? html`<button class=${`pr-badge pill-btn tone-${tone || "none"}`} title=${title} disabled=${disabled} onClick=${onClick}>${body}</button>`
		: html`<span class=${`pr-badge tone-${tone || "none"}`} title=${title}>${body}</span>`;
}

function AgeCounter({ pr, staleDays }: { pr: PullRequest; staleDays: number }): VNode | null {
	const days = daysOpen(pr);
	if (days === undefined) return null;
	const tone = pr.state === "OPEN" ? ageTone(days, staleDays) : "done";
	return html`<div class=${`pr-age age-${tone}`} title=${ageLabel(pr)}>
		<span class="pr-age-n">${days}</span>
		<span class="pr-age-k">${days === 1 ? "day" : "days"}<br />${pr.state === "OPEN" ? "open" : "was open"}</span>
	</div>`;
}

function GhLabel({ label }: { label: PrLabel }): VNode {
	const color = /^[0-9a-f]{6}$/i.test(label.color ?? "") ? `#${label.color}` : "var(--ink-faint)";
	return html`<span class="gh-label" style=${`--l:${color}`}>${label.name}</span>`;
}

function PrCard({ pr, staleDays, task }: { pr: PullRequest; staleDays: number; task?: Task }): VNode {
	const [open, setOpen] = useState(pr.checksState === "failed");
	const checks = pr.checks ?? [];
	const sorted = [...checks].sort((a, b) => (CHECK_RANK[a.state] ?? 3) - (CHECK_RANK[b.state] ?? 3));
	const passed = checks.filter((c) => c.state === "passed").length;
	const ids = agentsOf(pr);
	const status = prStatus(pr);
	const meta = STATUSES.find((s) => s.key === status) ?? { key: status, label: status, icon: "●" };
	const [ciTone, ciText] = CI_BADGE[pr.checksState ?? "none"] ?? NO_CHECKS;
	const [reviewTone, reviewText] = REVIEW_BADGE[pr.reviewDecision ?? "NONE"] ?? NO_REVIEW;
	const [mergeTone, mergeText] = MERGE_BADGE[pr.mergeable ?? "UNKNOWN"] ?? CHECKING;
	const reasons = attentionReasons(pr, staleDays);
	const sized = Number.isFinite(pr.additions) || Number.isFinite(pr.changedFiles);
	return html`<div class=${`card glossy pr-card st-${status}`} style=${`--c:${colorOf(ids[0])}`} data-pr=${pr.id}>
		<div class="pr-stripe"></div>
		<div class="pr-head">
			<div class="col" style="gap:6px;min-width:0;flex:1">
				<div class="row tiny muted wrap" style="gap:8px">
					<span class=${`pr-status st-${status}`}>${meta.icon} ${meta.label}</span>
					<span class="mono ellipsis">${pr.repo}</span>
					<span class="faint mono">#${pr.number}</span>
					${pr.watched ? html`<span class="pill accent" title="Linked by an agent, tracked outside its working directory">watched</span>` : null}
				</div>
				<a class="pr-title" href=${pr.url} target="_blank" rel="noreferrer">${pr.title}</a>
				<div class="row tiny muted wrap" style="gap:6px">
					${pr.author ? html`<span>by <b class="pr-author">${pr.author}</b></span><span class="faint">·</span>` : null}
					<span class="mono branch">${pr.head}</span>
					<span class="faint">→</span>
					<span class="mono branch">${pr.base}</span>
					${sized
						? html`<span class="faint">·</span><span class="pr-size"><span class="add">+${pr.additions ?? 0}</span> <span class="del">−${pr.deletions ?? 0}</span>${Number.isFinite(pr.changedFiles) ? html` <span class="faint">in ${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}</span>` : null}</span>`
						: null}
				</div>
			</div>
			<${AgeCounter} pr=${pr} staleDays=${staleDays} />
		</div>
		<div class="row wrap" style="gap:6px">
			<${Badge} name="CI" tone=${ciTone} disabled=${!checks.length} title=${checks.length ? "Show checks" : "No checks reported"} onClick=${() => setOpen(!open)}>
				${ciText}${checks.length ? ` ${passed}/${checks.length}` : ""} ${checks.length ? html`<${Chevron} open=${open} />` : null}
			<//>
			<${Badge} name="Review" tone=${reviewTone}>${reviewText}<//>
			${status === "merged" || status === "closed" ? null : html`<${Badge} name="Merge" tone=${mergeTone}>${mergeText}<//>`}
			${(pr.labels ?? []).map((label) => html`<${GhLabel} label=${label} />`)}
		</div>
		${reasons.length
			? html`<div class="pr-reasons row wrap">${reasons.map((r) => html`<span class=${`pr-reason tone-${r.tone}`}>${r.tone === "ok" ? "✓" : "!"} ${r.text}</span>`)}</div>`
			: null}
		${open && checks.length
			? html`<div class="well col pr-checks">
					${sorted.map(
						(check) => html`<div class="row small">
							<span class=${`check-mark ${check.state}`}>${CHECK_ICON[check.state] ?? "·"}</span>
							<span class="ellipsis" style="flex:1">${check.name}</span>
							${check.url ? html`<a class="tiny" href=${check.url} target="_blank" rel="noreferrer">details ↗</a>` : null}
						</div>`,
					)}
				</div>`
			: null}
		<div class="row wrap pr-foot">
			${ids.map((id) => html`<${SessionChip} id=${id} onClick=${() => navigate(`#/agents/${encodeURIComponent(id)}`)} />`)}
			${task ? html`<a class="pill task-chip" href="#/tasks" title=${`Task: ${task.title}`}>☐ ${task.title.length > 30 ? `${task.title.slice(0, 29)}…` : task.title}</a>` : null}
			<span class="spacer"></span>
			<span class="tiny faint">${ageLabel(pr)}${pr.mergedAt ? ` · merged ${timeAgo(Date.parse(pr.mergedAt))} ago` : ""} · polled ${timeAgo(pr.lastPolled ?? pr.updatedAt)}</span>
		</div>
	</div>`;
}

function Select({ label, value, options, onChange, all }: { label: string; value: string; options: Option[]; onChange: (value: string) => void; all: string }): VNode {
	return html`<label class="pr-filter">
		<span class="tiny faint">${label}</span>
		<select class="input" aria-label=${label} value=${value} onChange=${(e: Event) => onChange(valueOf(e))}>
			<option value="">${all}</option>
			${options.map((o) => html`<option value=${o.key}>${o.label}</option>`)}
		</select>
	</label>`;
}

function Group({ title, tone, prs, staleDays, tasks, collapsible = false, extra = null, task }: { title: string; tone: string; prs: PullRequest[]; staleDays: number; tasks: Map<string, Task>; collapsible?: boolean; extra?: ComponentChildren; task?: Task | null }): VNode | null {
	const [expanded, setExpanded] = useState(false);
	const open = !collapsible || expanded;
	if (!prs.length) return null;
	return html`<section class=${`pr-group${task !== undefined ? " pr-task-group" : ""}`} data-group=${task?.id ?? (task === null ? "none" : title)}>
		<div class="row wrap" style="gap:10px">
			<button class=${`pr-group-head tone-${tone}`} disabled=${!collapsible} onClick=${() => setExpanded(!expanded)}>
				<span>${title}</span>
				<span class="pr-group-n">${prs.length}</span>
				<${Chevron} open=${open} />
			</button>
			${extra}
		</div>
		${open ? html`<div class="grid cards">${prs.map((pr) => html`<${PrCard} key=${pr.id} pr=${pr} staleDays=${staleDays} task=${task === undefined && pr.taskId ? tasks.get(pr.taskId) : undefined} />`)}</div>` : null}
	</section>`;
}

const TASK_TONE: Record<string, string> = { doing: "accent", review: "warn", todo: "", done: "ok" };

function TaskGroup({ group, staleDays, tasks }: { group: Grouped<PullRequest>; staleDays: number; tasks: Map<string, Task> }): VNode {
	const { task, prs, attention, active } = group;
	const summary = [`${active} open`, attention ? `${attention} need attention` : "", prs.length > active ? `${prs.length - active} merged or closed` : ""].filter(Boolean).join(" · ");
	const extra = html`${task ? html`<span class=${`pill ${TASK_TONE[task.status] ?? ""}`}>${task.status}</span>` : null}
		<span class="tiny muted">${summary}</span>
		${task?.owner ? html`<${SessionChip} id=${task.owner} onClick=${() => navigate(`#/agents/${encodeURIComponent(task.owner ?? "")}`)} />` : null}
		${task ? html`<a class="tiny link-btn" href="#/tasks">open task ↗</a>` : null}`;
	return html`<${Group}
		title=${task ? `☐ ${task.title}` : "No task"}
		tone=${attention ? "bad" : task ? "task" : "done"}
		prs=${prs}
		staleDays=${staleDays}
		tasks=${tasks}
		task=${task ?? null}
		collapsible=${task?.status === "done" && !active}
		extra=${extra}
	/>`;
}

export function PrsView() {
	const state = useStore();
	useTick(15000);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [filters, setFiltersState] = useState(loadFilters);
	const staleDays = Math.max(1, Number(state.config?.prStaleDays) || 7);
	const setFilters = (patch: Partial<Filters> | ((current: Filters) => Filters)): void => {
		const next = typeof patch === "function" ? patch(filters) : { ...filters, ...patch };
		setFiltersState(next);
		saveFilters(next);
	};
	const all = [...state.prs.values()];
	const active = all.filter((p) => p.state === "OPEN");
	const counts = quickCounts(all, { staleDays });
	const shown = sortPrs(
		all.filter((pr) => matchesFilters(pr, filters, { staleDays })),
		filters.sort,
		{ staleDays },
	);
	const repos = [...new Set(all.map((p) => p.repo))].sort().map((repo) => ({ key: repo, label: repo }));
	const agents = [...new Set(all.flatMap(agentsOf))].map((id) => ({ key: id, label: sessionName(state.sessions.get(id) ?? { id }) }));
	const filtered = activeFilterCount(filters);
	const groups = groupPrs(shown, { staleDays });
	const taskGroups = filters.group === "task" ? groupByTask(shown, state.tasks, { staleDays }) : [];
	const clearFilters = () => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort, group: filters.group });

	const refresh = async () => {
		setBusy(true);
		setError("");
		try {
			await api("POST", "/api/prs/refresh");
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const statusTabs = [{ key: "active", label: "Active" }, ...STATUSES, { key: "", label: "All" }];

	const body = () => {
		if (state.hub?.gh === false) return html`<${Empty} icon="⑂" title="GitHub CLI not found">Install <code>gh</code> and run <code>gh auth login</code> so the hub can track pull requests for your agents' branches.<//>`;
		if (!all.length) return html`<${Empty} icon="⑂" title="No pull requests yet">PRs for branches your online agents are working on show up here automatically.<//>`;
		if (!shown.length)
			return html`<${Empty} icon="⌕" title="No pull requests match these filters">
				<button class="btn" onClick=${clearFilters}>Clear filters</button>
			<//>`;
		if (filters.group === "task")
			return html`<div class="col" style="gap:18px">
				${taskGroups.map((g) => html`<${TaskGroup} key=${g.key || "none"} group=${g} staleDays=${staleDays} tasks=${state.tasks} />`)}
			</div>`;
		if (filters.group === "none") return html`<div class="grid cards">${shown.map((pr) => html`<${PrCard} key=${pr.id} pr=${pr} staleDays=${staleDays} task=${pr.taskId ? state.tasks.get(pr.taskId) : undefined} />`)}</div>`;
		return html`<div class="col" style="gap:18px">
			<${Group} title="Needs attention" tone="bad" prs=${groups.attention} staleDays=${staleDays} tasks=${state.tasks} />
			<${Group} title="In progress" tone="ok" prs=${groups.active} staleDays=${staleDays} tasks=${state.tasks} />
			<${Group} title="Merged and closed" tone="done" prs=${groups.done} staleDays=${staleDays} tasks=${state.tasks} collapsible=${filters.status !== "merged" && filters.status !== "closed"} />
		</div>`;
	};

	return html`<div class="page prs-page">
		<div class="page-head">
			<div>
				<div class="page-title">Pull requests</div>
				<div class="page-sub">${active.length} open · ${counts.attention} need attention · stale after ${staleDays} days${state.config?.prPollSeconds ? ` · polls every ${state.config.prPollSeconds}s` : ""}</div>
			</div>
			<span class="spacer"></span>
			${error ? html`<span class="small" style="color:var(--bad)">${error}</span>` : null}
			<button class="btn" disabled=${busy || state.hub?.gh === false} onClick=${refresh}>${busy ? "Refreshing…" : "↻ Refresh"}</button>
		</div>
		${all.length
			? html`<div class="pr-quick">
					${QUICK.map(
						(q) => html`<button class=${`pr-quick-tile tone-${counts[q.key] ? q.tone : "zero"} ${filters.quick === q.key ? "on" : ""}`} aria-pressed=${filters.quick === q.key} onClick=${() => setFilters({ quick: filters.quick === q.key ? "" : q.key, status: filters.quick === q.key ? filters.status : "active" })}>
							<span class="pr-quick-n">${counts[q.key]}</span>
							<span class="pr-quick-k">${q.label}</span>
						</button>`,
					)}
				</div>
				<div class="pr-filters">
					<div class="segmented pr-status-tabs">
						${statusTabs.map((s) => html`<button class=${filters.status === s.key ? "on" : ""} onClick=${() => setFilters({ status: s.key })}>${s.label}</button>`)}
					</div>
					<input class="input pr-search" type="search" placeholder="Search PRs…" title="Matches title, repo, number, branch, author and labels" value=${filters.text} onInput=${(e: Event) => setFilters({ text: valueOf(e) })} />
					<${Select} label="CI" value=${filters.ci} options=${CI_STATES} all="Any CI" onChange=${(ci: string) => setFilters({ ci })} />
					<${Select} label="Review" value=${filters.review} options=${REVIEW_STATES} all="Any review" onChange=${(review: string) => setFilters({ review })} />
					${agents.length > 1 ? html`<${Select} label="Agent" value=${filters.agent} options=${agents} all="All agents" onChange=${(agent: string) => setFilters({ agent })} />` : null}
					${repos.length > 1 ? html`<${Select} label="Repo" value=${filters.repo} options=${repos} all="All repos" onChange=${(repo: string) => setFilters({ repo })} />` : null}
				</div>
				<div class="row tiny muted pr-showing">
					<span>Showing ${shown.length} of ${all.length}</span>
					${filtered ? html`<button class="link-btn" onClick=${clearFilters}>clear ${filtered} ${filtered === 1 ? "filter" : "filters"}</button>` : null}
					<span class="spacer"></span>
					<label class="row pr-sort">
						<span>Group by</span>
						<select class="input" aria-label="Group by" value=${filters.group} onChange=${(e: Event) => setFilters({ group: valueOf(e) })}>
							${GROUPS.map((g) => html`<option value=${g.key}>${g.label}</option>`)}
						</select>
					</label>
					<label class="row pr-sort">
						<span>Sort</span>
						<select class="input" aria-label="Sort" value=${filters.sort} onChange=${(e: Event) => setFilters({ sort: valueOf(e) })}>
							${SORTS.map((s) => html`<option value=${s.key}>${s.label}</option>`)}
						</select>
					</label>
				</div>`
			: null}
		${body()}
	</div>`;
}
