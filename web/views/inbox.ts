import { type VNode, html, useState } from "../vendor/preact-htm.js";
import type { InboxItem as Item } from "../../hub/types.ts";
import { Icon } from "../lib/icons.ts";
import { api, sessionOf, sorted, useStore } from "../lib/store.ts";
import { Empty, LineStats, Markdown, SessionChip, colorOf, navigate, timeAgo, useTick, valueOf } from "../lib/util.ts";

const KINDS: Record<string, { icon: string; label: string; color: string }> = {
	review: { icon: "◧", label: "Review", color: "var(--warn)" },
	changeset: { icon: "◧", label: "Changes", color: "var(--warn)" },
	question: { icon: "?", label: "Question", color: "var(--warn)" },
	conflict: { icon: "⚠", label: "Conflict", color: "var(--warn)" },
	error: { icon: "!", label: "Error", color: "var(--bad)" },
	test_fail: { icon: "✗", label: "Tests", color: "var(--bad)" },
	message: { icon: "✉", label: "Message", color: "var(--accent-hi)" },
	pr: { icon: "⑂", label: "PR", color: "var(--accent-hi)" },
	done: { icon: "✓", label: "Done", color: "var(--ok)" },
	stuck: { icon: "↻", label: "Stuck", color: "var(--bad)" },
	stalled: { icon: "…", label: "Quiet", color: "var(--warn)" },
	budget: { icon: "$", label: "Budget", color: "var(--bad)" },
	cleanup: { icon: "⌫", label: "Cleanup", color: "var(--accent-hi)" },
};
const PRIORITY: Record<string, number> = { review: 0, changeset: 0, question: 0, conflict: 1, stuck: 1, budget: 1, stalled: 1, error: 1, test_fail: 2, message: 2, pr: 3, cleanup: 3, done: 4 };

function QuestionAnswer({ item }: { item: Item }): VNode {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const send = async (answer: string): Promise<void> => {
		if (!answer.trim()) return;
		setBusy(true);
		try {
			await api("POST", `/api/inbox/${item.id}/answer`, { text: answer });
		} finally {
			setBusy(false);
		}
	};
	return html`<div class="col" style="margin-top:10px">
		${item.options?.length
			? html`<div class="row wrap">${item.options.map((o: string) => html`<button class="btn sm" disabled=${busy} onClick=${() => send(o)}>${o}</button>`)}</div>`
			: null}
		<div class="composer">
			<input
				class="input"
				placeholder="Type an answer…"
				value=${text}
				onInput=${(e: Event) => setText(valueOf(e))}
				onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && send(text)}
			/>
			<button class="send-btn" title="Answer (Enter)" disabled=${busy || !text.trim()} onClick=${() => send(text)}><${Icon} name="send" size=${16} /></button>
		</div>
	</div>`;
}

function ReplyToAgent({ item }: { item: Item }): VNode {
	const [text, setText] = useState("");
	const [sent, setSent] = useState(false);
	const send = async () => {
		if (!text.trim()) return;
		await api("POST", `/api/sessions/${encodeURIComponent(item.sessionId ?? "")}/message`, { text, deliverAs: "followUp" });
		await api("POST", `/api/inbox/${item.id}/resolve`, { outcome: "replied" });
		setSent(true);
	};
	if (sent) return html`<div class="small muted" style="margin-top:8px">Reply sent ✓</div>`;
	return html`<div class="composer" style="margin-top:10px">
		<input class="input" placeholder="Reply to the agent…" value=${text} onInput=${(e: Event) => setText(valueOf(e))} onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && send()} />
		<button class="send-btn" title="Reply (Enter)" disabled=${!text.trim()} onClick=${send}><${Icon} name="send" size=${16} /></button>
	</div>`;
}

function InboxItem({ item }: { item: Item }): VNode {
	const state = useStore();
	const review = item.kind === "review" || item.kind === "conflict" ? state.reviews.get(item.refId ?? "") : null;
	const changeset = item.kind === "changeset" ? state.changesets.get(item.refId ?? "") : null;
	const session = sessionOf(item.sessionId);
	const kind = KINDS[item.kind] ?? { icon: "•", label: item.kind, color: "var(--ink-soft)" };
	const open = () => item.path && navigate(item.path);
	const dismiss = (e: Event): void => {
		e.stopPropagation();
		api("POST", `/api/inbox/${item.id}/resolve`, {});
	};
	const actionable = ["review", "changeset", "conflict", "test_fail", "error", "done", "pr", "stuck", "stalled", "budget", "cleanup"].includes(item.kind) && item.path && item.path !== "#/inbox";
	const body = item.body && item.body.trim() !== item.title?.trim() && changeset?.kind !== "bash" ? item.body : "";
	return html`<div class=${`card inbox-item ${item.resolved ? "resolved" : ""}`} style=${`--c:${colorOf(session)}`}>
		<div class="accent-bar"></div>
		<div class="inbox-icon" style=${`color:${kind.color}`}><${Icon} name=${item.kind} size=${17} /></div>
		<div style="min-width:0">
			<div class="row wrap" style="gap:8px;margin-bottom:4px">
				${session ? html`<${SessionChip} session=${session} onClick=${() => navigate(`#/agents/${encodeURIComponent(session.id)}`)} />` : null}
				<span class="pill">${kind.label}</span>
				<span class="tiny faint">${timeAgo(item.createdAt)}</span>
				${item.resolved ? html`<span class="pill ok">${item.outcome ?? "resolved"}</span>` : null}
				${review?.step ? html`<span class="tiny faint ellipsis" style="max-width:260px" title="Active plan step">▸ ${review.step}</span>` : null}
			</div>
			<div class="row" style="gap:10px;align-items:baseline">
				<div class="inbox-title">${item.title}</div>
				${item.kind === "review" ? html`<${LineStats} stats=${review?.stats} />` : null}
			</div>
			${changeset?.title && changeset.kind === "bash" ? html`<code class="inbox-command">$ ${changeset.title}</code>` : null}
			${body ? html`<${Markdown} text=${body} class="inbox-body" />` : null}
			${item.answer ? html`<div class="small" style="margin-top:6px;color:var(--ok)">↳ ${item.answer}</div>` : null}
			${!item.resolved && item.kind === "question" ? html`<${QuestionAnswer} item=${item} />` : null}
			${!item.resolved && item.kind === "message" ? html`<${ReplyToAgent} item=${item} />` : null}
		</div>
		<div class="inbox-actions">
			${actionable ? html`<button class="btn sm primary" onClick=${open}>Open</button>` : null}
			${!item.resolved && !["review", "question", "changeset"].includes(item.kind) ? html`<button class="btn sm ghost" onClick=${dismiss}>Dismiss</button>` : null}
		</div>
	</div>`;
}

export function InboxView() {
	const state = useStore();
	useTick(20000);
	const [showResolved, setShowResolved] = useState(false);
	const [filter, setFilter] = useState<string | null>(null);
	const all = sorted(state.inbox).filter((i) => !filter || i.sessionId === filter);
	const open = all.filter((i) => !i.resolved).sort((a, b) => (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9) || b.createdAt - a.createdAt);
	const now = open.filter((i) => i.priority !== "fyi");
	const later = open.filter((i) => i.priority === "fyi");
	const resolved = all.filter((i) => i.resolved).slice(0, 60);
	const sessionIds = [...new Set(sorted(state.inbox).filter((i) => !i.resolved).map((i) => i.sessionId).filter(Boolean))];

	return html`<div class="page">
		<div class="page-head">
			<div>
				<h1 class="page-title">Inbox</h1>
				<div class="page-sub">${now.length ? `${now.length} thing${now.length > 1 ? "s" : ""} need you${later.length ? `, ${later.length} for your information` : ""}` : later.length ? `Nothing blocks on you · ${later.length} for your information` : "All clear"}</div>
			</div>
			<div class="spacer"></div>
			<div class="row wrap">
				${sessionIds.map((id) => html`<${SessionChip} id=${id ?? undefined} on=${filter === id} onClick=${() => setFilter(filter === id ? null : (id ?? null))} />`)}
			</div>
			<button class="btn sm" onClick=${() => api("POST", "/api/inbox/resolve-all", {})}>Clear notifications</button>
			<button class=${`btn sm ${showResolved ? "pressed" : ""}`} onClick=${() => setShowResolved(!showResolved)}>History</button>
		</div>
		<div class="col" style="gap:14px">
			${now.length ? html`<h3 class="section-title">Needs you</h3>${now.map((item) => html`<${InboxItem} key=${item.id} item=${item} />`)}` : null}
			${later.length ? html`<h3 class="section-title">For your information</h3>${later.map((item) => html`<${InboxItem} key=${item.id} item=${item} />`)}` : null}
			${!open.length ? html`<${Empty} icon="✦" title="Nothing needs you right now">Reviews, questions, stuck agents and anything else that blocks on you lands here first. Finished runs and PR news go below it.<//>` : null}
		</div>
		${showResolved && resolved.length
			? html`<h3 style="margin:28px 0 12px" class="muted">History</h3>
				<div class="col" style="gap:12px">${resolved.map((item) => html`<${InboxItem} key=${item.id} item=${item} />`)}</div>`
			: null}
	</div>`;
}
