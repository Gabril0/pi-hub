import { type ComponentChildren, type VNode, html, useEffect, useState } from "../vendor/preact-htm.js";
import type { AutoApproveRule, HubConfig, Session } from "../../hub/types.ts";
import type { HubInfo } from "../lib/store.ts";
import { api, sorted, useStore } from "../lib/store.ts";
import { Stat, Empty, Status, Switch, colorOf, navigate, sessionName, timeAgo, useTick, valueOf, errorText } from "../lib/util.ts";
import { ReviewModeToggle, knownModels } from "./agents.ts";

const NOTIFICATION_KINDS = [
	{ kind: "review", label: "Diff reviews" },
	{ kind: "question", label: "Questions" },
	{ kind: "done", label: "Agent finished" },
	{ kind: "error", label: "Agent errors" },
	{ kind: "message", label: "Messages" },
	{ kind: "test_fail", label: "Test failures" },
	{ kind: "pr", label: "Pull request updates" },
	{ kind: "conflict", label: "Edit conflicts" },
];

function withDefaults(config: HubConfig | null): HubConfig {
	const base: Partial<HubConfig> = structuredClone(config ?? {});
	const kinds = { ...Object.fromEntries(NOTIFICATION_KINDS.map((k) => [k.kind, true])), ...(base.notifications?.kinds ?? {}) };
	const notifications = { enabled: true, sound: true, digest: false, ...base.notifications, kinds };
	const review = {
		autoApprove: [] as AutoApproveRule[],
		contextLines: 3,
		explainDiagrams: true,
		lookahead: true,
		adaptiveBuffer: true,
		testEvidence: true,
		testTimeoutSeconds: 300,
		testConcurrency: 1,
		focusedTests: false,
		...base.review,
		earnedTrust: { enabled: false, maxLines: 20, minDecisions: 8, minRate: 0.9, ...base.review?.earnedTrust },
	};
	review.autoApprove = review.autoApprove.map((rule) => ({ tool: "", session: "", ...rule }));
	return {
		...base,
		notifications,
		review,
		summaries: { onAgentEnd: true, minTurns: 3, ...base.summaries },
		prPollSeconds: base.prPollSeconds ?? 90,
		prStaleDays: base.prStaleDays ?? 7,
		openBrowserOnReview: base.openBrowserOnReview ?? true,
		piCommand: base.piCommand ?? "pi",
		models: { default: "", ...base.models },
		budget: { perRun: 0, stop: false, ...base.budget },
		stallMinutes: base.stallMinutes ?? 10,
	};
}

function cleanRules(rules: AutoApproveRule[]): AutoApproveRule[] {
	return rules
		.filter((rule) => rule.glob?.trim())
		.map((rule) => {
			const out: AutoApproveRule = { glob: rule.glob.trim() };
			if (rule.tool) out.tool = rule.tool;
			if (rule.session?.trim()) out.session = rule.session.trim();
			return out;
		});
}

function Section({ title, sub, children }: { title: string; sub?: string; children?: ComponentChildren }): VNode {
	return html`<div class="card glossy settings-section">
		<div style="margin-bottom:14px">
			<h3 style="font-size:16px">${title}</h3>
			${sub ? html`<div class="small faint" style="margin-top:2px">${sub}</div>` : null}
		</div>
		<div class="col" style="gap:12px">${children}</div>
	</div>`;
}

function NumberField({ label, value, min = 0, onChange, suffix }: { label: string; value: number; min?: number; onChange: (value: number) => void; suffix?: string }): VNode {
	return html`<label class="row small" style="gap:10px">
		<span style="flex:1">${label}</span>
		<input class="input" type="number" min=${min} style="width:110px" value=${value} onInput=${(e: Event) => {
			const raw = valueOf(e);
			if (raw !== "") onChange(Number(raw));
		}} />
		${suffix ? html`<span class="tiny faint">${suffix}</span>` : null}
	</label>`;
}

function BrowserNotifications() {
	const supported = "Notification" in window;
	const [permission, setPermission] = useState<string>(supported ? Notification.permission : "unsupported");
	const request = async () => {
		if (!supported) return;
		setPermission(await Notification.requestPermission());
	};
	const tone = permission === "granted" ? "ok" : permission === "denied" ? "bad" : "warn";
	return html`<div class="row small">
		<span style="flex:1">Desktop notifications when the tab is hidden</span>
		<span class=${`pill ${tone}`}>${permission}</span>
		<button class="btn sm" disabled=${!supported || permission === "granted"} onClick=${request}>Request permission</button>
	</div>`;
}

function RenameCell({ session }: { session: Session }): VNode {
	const [name, setName] = useState(session.name ?? "");
	const [saved, setSaved] = useState(false);
	useEffect(() => setName(session.name ?? ""), [session.name]);
	const commit = async () => {
		if (name === (session.name ?? "")) return;
		await api("POST", `/api/sessions/${encodeURIComponent(session.id)}/rename`, { name }).catch((error: unknown) => alert(errorText(error)));
		setSaved(true);
		setTimeout(() => setSaved(false), 1200);
	};
	return html`<div class="row" style="gap:6px">
		<input
			class="input"
			style="padding:6px 10px;min-width:120px"
			value=${name}
			placeholder=${sessionName(session)}
			onInput=${(e: Event) => setName(valueOf(e))}
			onKeyDown=${(e: KeyboardEvent) => e.key === "Enter" && commit()}
			onBlur=${commit}
		/>
		${saved ? html`<span class="tiny" style="color:var(--ok)">✓</span>` : null}
	</div>`;
}

function SessionsTable({ sessions }: { sessions: Session[] }): VNode {
	const setTrust = (session: Session, auto: boolean): Promise<unknown> => api("POST", `/api/sessions/${encodeURIComponent(session.id)}/trust`, { mode: auto ? "auto" : "review" }).catch((error: unknown) => alert(errorText(error)));
	const forget = async (session: Session): Promise<void> => {
		if (!confirm(`Forget ${sessionName(session)}? Its history and events will be removed.`)) return;
		await api("DELETE", `/api/sessions/${encodeURIComponent(session.id)}`).catch((error: unknown) => alert(errorText(error)));
	};
	if (!sessions.length) return html`<div class="small faint">No sessions have connected yet.</div>`;
	return html`<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th></th>
					<th>Name</th>
					<th>Working directory</th>
					<th>Status</th>
					<th>Review</th>
					<th>Auto-approve edits</th>
					<th>Last seen</th>
					<th></th>
				</tr>
			</thead>
			<tbody>
				${sessions.map(
					(s: Session) => html`<tr key=${s.id} class=${s.online ? "" : "offline-row"}>
						<td><span class=${`dot ${s.online ? "" : "dim"}`} style=${`--c:${colorOf(s)}`} title=${s.color?.name ?? ""}></span></td>
						<td><${RenameCell} session=${s} /></td>
						<td class="mono tiny ellipsis" style="max-width:280px" title=${s.cwd}>${s.cwd}</td>
						<td><${Status} value=${s.online ? s.status : "offline"} /></td>
						<td><${ReviewModeToggle} session=${s} showLabel=${false} /></td>
						<td><${Switch} on=${s.trust === "auto"} onChange=${(value: boolean) => setTrust(s, value)} label=${s.trust === "auto" ? "auto" : "review"} /></td>
						<td class="tiny faint">${s.online ? "online" : `${timeAgo(s.lastSeen)} ago`}</td>
						<td>
							<div class="row" style="justify-content:flex-end">
								<button class="btn sm ghost" onClick=${() => navigate(`#/agents/${encodeURIComponent(s.id)}`)}>Open</button>
								${s.online ? null : html`<button class="btn sm bad" onClick=${() => forget(s)}>Forget</button>`}
							</div>
						</td>
					</tr>`,
				)}
			</tbody>
		</table>
	</div>`;
}

export function SettingsView() {
	const state = useStore();
	useTick(30000);
	const [draft, setDraft] = useState(() => withDefaults(state.config));
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");

	useEffect(() => {
		if (!dirty) setDraft(withDefaults(state.config));
	}, [state.config]);

	const update = (mutate: (draft: HubConfig) => unknown): void => {
		setDraft((current) => {
			const next = structuredClone(current);
			mutate(next);
			return next;
		});
		setDirty(true);
		setMessage("");
	};

	const save = async () => {
		setBusy(true);
		try {
			const payload = structuredClone(draft);
			payload.review.autoApprove = cleanRules(payload.review.autoApprove);
			payload.review.contextLines = Number(payload.review.contextLines) || 0;
			payload.summaries.minTurns = Number(payload.summaries.minTurns) || 0;
			payload.prPollSeconds = Math.max(15, Number(payload.prPollSeconds) || 90);
			payload.prStaleDays = Math.max(1, Number(payload.prStaleDays) || 7);
			payload.piCommand = payload.piCommand?.trim() || "pi";
			payload.budget.perRun = Math.max(0, Number(payload.budget.perRun) || 0);
			payload.stallMinutes = Math.max(1, Number(payload.stallMinutes) || 10);
			payload.review.testTimeoutSeconds = Math.max(10, Number(payload.review.testTimeoutSeconds) || 300);
			payload.review.testConcurrency = Math.max(1, Number(payload.review.testConcurrency) || 1);
			payload.review.earnedTrust.maxLines = Math.max(1, Number(payload.review.earnedTrust.maxLines) || 20);
			const { config } = await api<{ config: HubConfig }>("PUT", "/api/config", { ...(state.config ?? {}), ...payload });
			state.config = config;
			setDraft(withDefaults(config));
			setDirty(false);
			setMessage("Saved ✓");
		} catch (error) {
			setMessage(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	const reset = () => {
		setDraft(withDefaults(state.config));
		setDirty(false);
		setMessage("");
	};

	if (!state.config) return html`<div class="page"><${Empty} icon="⚙" title="Loading settings…" /></div>`;

	const n = draft.notifications;
	const rules = draft.review.autoApprove;
	const sessions = sorted(state.sessions, "lastSeen", true).sort((a, b) => Number(b.online) - Number(a.online));
	const hub: Partial<HubInfo> = state.hub ?? {};
	const models = knownModels([...state.sessions.values()]);

	return html`<div class="page">
		<div class="page-head">
			<div>
				<div class="page-title">Settings</div>
				<div class="page-sub">Hub configuration is stored in ${hub.dir ? html`<span class="mono">${hub.dir}</span>` : "the hub directory"}</div>
			</div>
			<span class="spacer"></span>
			${message ? html`<span class="small" style=${`color:${message.startsWith("Saved") ? "var(--ok)" : "var(--bad)"}`}>${message}</span>` : null}
			${dirty ? html`<button class="btn ghost" onClick=${reset}>Discard</button>` : null}
			<button class="btn primary" disabled=${!dirty || busy} onClick=${save}>${busy ? "Saving…" : "Save changes"}</button>
		</div>

		<div class="settings-grid">
			<${Section} title="Notifications" sub="Toasts, sounds and desktop alerts for inbox items">
				<${Switch} on=${n.enabled !== false} onChange=${(v: boolean) => update((d) => (d.notifications.enabled = v))} label="Notifications enabled" />
				<${Switch} on=${n.sound !== false} onChange=${(v: boolean) => update((d) => (d.notifications.sound = v))} label="Play sounds" />
				<div class="well settings-kinds">
					${NOTIFICATION_KINDS.map(
						(k) => html`<${Switch} on=${n.kinds[k.kind] !== false} onChange=${(v: boolean) => update((d) => (d.notifications.kinds[k.kind] = v))} label=${k.label} />`,
					)}
				</div>
				<${BrowserNotifications} />
			<//>

			<${Section} title="Review" sub="Edits matching a rule are approved without opening a diff review">
				<div class="col" style="gap:8px">
					${rules.map(
						(rule: AutoApproveRule, index: number) => html`<div class="row rule-row">
							<input class="input mono" placeholder="glob, e.g. **/*.test.ts" value=${rule.glob} onInput=${(e: Event) => update((d) => (d.review.autoApprove[index] = { ...(d.review.autoApprove[index] ?? { glob: "" }), glob: valueOf(e) }))} />
							<select class="input" style="width:110px" value=${rule.tool ?? ""} onChange=${(e: Event) => update((d) => (d.review.autoApprove[index] = { ...(d.review.autoApprove[index] ?? { glob: "" }), tool: valueOf(e) }))}>
								<option value="">any tool</option>
								<option value="edit">edit</option>
								<option value="write">write</option>
							</select>
							<input class="input" style="width:150px" placeholder="any session" list="settings-session-names" value=${rule.session ?? ""} onInput=${(e: Event) => update((d) => (d.review.autoApprove[index] = { ...(d.review.autoApprove[index] ?? { glob: "" }), session: valueOf(e) }))} />
							<button class="btn sm icon ghost" title="Remove rule" onClick=${() => update((d) => d.review.autoApprove.splice(index, 1))}>✕</button>
						</div>`,
					)}
					${rules.length ? null : html`<div class="small faint">No auto-approve rules. Every edit waits for your review unless the session is trusted.</div>`}
					<datalist id="settings-session-names">${sessions.map((s) => html`<option value=${sessionName(s)} />`)}</datalist>
					<div><button class="btn sm" onClick=${() => update((d) => d.review.autoApprove.push({ glob: "", tool: "", session: "" }))}>Add rule</button></div>
				</div>
				<${NumberField} label="Diff context lines" value=${draft.review.contextLines} onChange=${(v: number) => update((d) => (d.review.contextLines = v))} />
				<${Switch} on=${draft.review.lookahead !== false} onChange=${(v: boolean) => update((d) => (d.review.lookahead = v))} label="Let agents prepare the next change while you review" />
				<${Switch} on=${draft.review.adaptiveBuffer !== false} onChange=${(v: boolean) => update((d) => (d.review.adaptiveBuffer = v))} label="Set how far ahead each agent works from how often you approve it" />
				<${Switch} on=${draft.review.testEvidence !== false} onChange=${(v: boolean) => update((d) => (d.review.testEvidence = v))} label="Run the tests on every change in a sandbox before you review it" />
				<${NumberField} label="Sandbox test time limit" value=${draft.review.testTimeoutSeconds} min=${10} suffix="seconds" onChange=${(v: number) => update((d) => (d.review.testTimeoutSeconds = v))} />
				<${NumberField} label="Sandbox test runs at once, across all repos" value=${draft.review.testConcurrency} min=${1} suffix="runs" onChange=${(v: number) => update((d) => (d.review.testConcurrency = v))} />
				<${Switch} on=${draft.review.focusedTests === true} onChange=${(v: boolean) => update((d) => (d.review.focusedTests = v))} label="Only run the tests next to the changed files, when the test runner allows it" />
				<${Switch} on=${Boolean(draft.review.earnedTrust?.enabled)} onChange=${(v: boolean) => update((d) => (d.review.earnedTrust = { ...d.review.earnedTrust, enabled: v }))} label="Earned trust: auto-approve small, low-risk changes whose tests pass, from agents you approve 90% of the time" />
				<${NumberField} label="Earned trust: largest change" value=${draft.review.earnedTrust?.maxLines ?? 20} min=${1} suffix="lines" onChange=${(v: number) => update((d) => (d.review.earnedTrust = { ...d.review.earnedTrust, maxLines: v }))} />
				<${Switch} on=${draft.review.explainDiagrams !== false} onChange=${(v: boolean) => update((d) => (d.review.explainDiagrams = v))} label="Draw a Mermaid diagram explaining complex changes" />
				<${Switch} on=${draft.openBrowserOnReview !== false} onChange=${(v: boolean) => update((d) => (d.openBrowserOnReview = v))} label="Open the browser when a review arrives" />
			<//>

			<${Section} title="Models" sub="The model every agent uses. An agent's own page can override it.">
				<label class="row small" style="gap:10px">
					<span style="flex:1">Model for all agents</span>
					<select class="input" style="max-width:320px" aria-label="Model for all agents" value=${draft.models.default} onChange=${(e: Event) => update((d) => (d.models.default = valueOf(e)))}>
						<option value="">Keep each agent's own model</option>
						${(models.some((m) => m.id === draft.models.default) || !draft.models.default ? models : [{ id: draft.models.default }, ...models]).map((model) => html`<option value=${model.id}>${model.id}</option>`)}
					</select>
				</label>
				<div class="tiny faint">${models.length ? `${models.length} models reported by connected agents. Agents without a key for the chosen model keep their own and show an error.` : "Models appear here once an agent connects."}</div>
			<//>

			<${Section} title="Attention" sub="What counts as needing you, and when to step in">
				<${Switch} on=${Boolean(draft.notifications.digest)} onChange=${(v: boolean) => update((d) => (d.notifications.digest = v))} label="Only alert me for things that block on me. Finished runs and PR news wait quietly in the inbox" />
				<${NumberField} label="Flag an agent as quiet after" value=${draft.stallMinutes} min=${1} suffix="minutes" onChange=${(v: number) => update((d) => (d.stallMinutes = v))} />
				<${NumberField} label="Cost limit per run (0 = none)" value=${draft.budget.perRun} min=${0} suffix="USD" onChange=${(v: number) => update((d) => (d.budget.perRun = v))} />
				<${Switch} on=${Boolean(draft.budget.stop)} onChange=${(v: boolean) => update((d) => (d.budget.stop = v))} label="Stop a run when it passes the limit" />
			<//>

			<${Section} title="Summaries" sub="Ask agents to summarize their run when they finish">
				<${Switch} on=${draft.summaries.onAgentEnd !== false} onChange=${(v: boolean) => update((d) => (d.summaries.onAgentEnd = v))} label="Summarize on agent end" />
				<${NumberField} label="Minimum turns before summarizing" value=${draft.summaries.minTurns} min=${1} onChange=${(v: number) => update((d) => (d.summaries.minTurns = v))} />
			<//>

			<${Section} title="Integrations" sub="GitHub polling and agent spawning">
				<${NumberField} label="Pull request poll interval" value=${draft.prPollSeconds} min=${15} suffix="seconds" onChange=${(v: number) => update((d) => (d.prPollSeconds = v))} />
				<${NumberField} label="Flag a pull request as stale after" value=${draft.prStaleDays} min=${1} suffix="days open" onChange=${(v: number) => update((d) => (d.prStaleDays = v))} />
				<label class="row small" style="gap:10px">
					<span style="flex:1">pi command used to spawn agents</span>
					<input class="input mono" style="width:200px" value=${draft.piCommand} placeholder="pi" onInput=${(e: Event) => update((d) => (d.piCommand = valueOf(e)))} />
				</label>
				<div class="row small">
					<span style="flex:1">GitHub CLI</span>
					<span class=${`pill ${hub.gh ? "ok" : "bad"}`}>${hub.gh ? "gh available" : "gh not found"}</span>
				</div>
			<//>
		</div>

		<div style="margin-top:18px">
			<${Section} title="Sessions" sub="Every agent the hub has seen. Trusted sessions skip diff review entirely.">
				<${SessionsTable} sessions=${sessions} />
			<//>
		</div>

		<div style="margin-top:18px">
			<${Section} title="Hub">
				<div class="stats">
					<div class="stat"><div class="stat-v">v${hub.version ?? "?"}</div><div class="stat-k">version</div></div>
					<${Stat} value=${hub.pid ?? "?"} label="pid" count=${false} />
					<${Stat} value=${hub.platform ?? "?"} label="platform" />
					<${Stat} value=${state.connected ? "live" : "offline"} label="stream" />
				</div>
				<div class="well mono tiny" style="word-break:break-all">${hub.dir ?? ""}</div>
			<//>
		</div>
	</div>`;
}
