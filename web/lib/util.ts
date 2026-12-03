import { type ComponentChildren, type VNode, html, useEffect, useState } from "../vendor/preact-htm.js";
import type { LineStats as Stats, Session } from "../../hub/types.ts";
import { allSessions, sessionOf } from "./store.ts";
import { TweenText } from "./motion.ts";

export interface Route {
	name: string;
	id: string | undefined;
	rest: string[];
	hash: string;
}

export function timeAgo(ts: number | undefined | null): string {
	if (!ts) return "";
	const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
	if (s < 10) return "now";
	if (s < 60) return `${s}s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h}h`;
	return `${Math.round(h / 24)}d`;
}

export function clock(ts: number): string {
	return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function duration(ms: number | undefined | null): string {
	if (ms == null) return "";
	if (ms < 1000) return `${ms}ms`;
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function money(value: number | undefined | null): string {
	if (!value) return "$0.00";
	return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

export function compact(n: number | undefined | null): string {
	if (!n) return "0";
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export function workspaceOf(session: Session | undefined): string {
	const path = String(session?.repoRoot || session?.cwd || session?.id || "").replace(/\\/g, "/").replace(/\/+$/, "");
	return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
}

export function workspaceSiblings(session: Session | undefined): Session[] {
	if (!session?.online) return [];
	const key = workspaceOf(session);
	return allSessions()
		.filter((s) => s.online && workspaceOf(s) === key)
		.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
}

export function workspaceOrdinal(session: Session | undefined): { ordinal: number; of: number } | undefined {
	const siblings = workspaceSiblings(session);
	if (!session || siblings.length < 2) return undefined;
	return { ordinal: siblings.findIndex((s) => s.id === session.id) + 1, of: siblings.length };
}

export function baseName(session: Session | undefined): string {
	if (!session) return "unknown";
	return session.name || session.repo || session.cwd?.split(/[\\/]/).pop() || session.id;
}

export function sessionName(session: Session | undefined): string {
	if (!session) return "unknown";
	const slot = workspaceOrdinal(session);
	return slot ? `${baseName(session)} #${slot.ordinal}` : baseName(session);
}

export function colorOf(sessionOrId: Session | string | undefined): string {
	const session = typeof sessionOrId === "string" ? sessionOf(sessionOrId) : sessionOrId;
	return session?.color?.hex ?? "#ff6b1a";
}

export function useTick(ms = 15000): void {
	const [, set] = useState(0);
	useEffect(() => {
		const id = setInterval(() => set((v) => v + 1), ms);
		return () => clearInterval(id);
	}, [ms]);
}

export function navigate(hash: string): void {
	if (location.hash !== hash) location.hash = hash;
}

export function useRoute(): Route {
	const [hash, setHash] = useState(location.hash || "#/inbox");
	useEffect(() => {
		const onChange = () => setHash(location.hash || "#/inbox");
		addEventListener("hashchange", onChange);
		return () => removeEventListener("hashchange", onChange);
	}, []);
	const parts = hash.replace(/^#\/?/, "").split("/").map((part) => decodeURIComponent(part));
	return { name: parts[0] || "inbox", id: parts[1], rest: parts.slice(2), hash };
}

export function Markdown({ text, class: cls = "" }: { text: string | undefined | null; class?: string }): VNode {
	const rendered = window.marked ? window.marked.parse(String(text ?? ""), { breaks: true, gfm: true }) : escapeHtml(text);
	return html`<div class=${`markdown ${cls}`} dangerouslySetInnerHTML=${{ __html: sanitize(rendered) }}></div>`;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text: string | undefined | null): string {
	return String(text ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

const ALLOWED_TAGS = new Set(["P", "BR", "STRONG", "EM", "B", "I", "CODE", "PRE", "UL", "OL", "LI", "BLOCKQUOTE", "A", "H1", "H2", "H3", "H4", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "HR", "DEL", "SPAN"]);
const DROPPED_TAGS = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "NOSCRIPT", "SVG", "MATH", "TEXTAREA", "SELECT", "BUTTON", "INPUT", "LINK", "META", "BASE", "FRAME", "FRAMESET", "TITLE", "HEAD"]);
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function safeHref(value: string): boolean {
	const href = value.trim();
	if (href.startsWith("#")) return true;
	try {
		return SAFE_PROTOCOLS.has(new URL(href).protocol);
	} catch {
		return false;
	}
}

function keepAttribute(element: Element, attr: Attr): boolean {
	const tag = element.tagName;
	if (attr.name === "title") return true;
	if (attr.name === "href") return tag === "A" && safeHref(attr.value);
	if (attr.name === "class") return tag === "CODE" || tag === "SPAN";
	if (attr.name === "colspan" || attr.name === "rowspan") return (tag === "TD" || tag === "TH") && /^\d{1,3}$/.test(attr.value.trim());
	return false;
}

function cleanChildren(parent: ParentNode): void {
	for (const child of [...parent.childNodes]) {
		if (child.nodeType === Node.TEXT_NODE) continue;
		if (!(child instanceof Element)) {
			child.parentNode?.removeChild(child);
			continue;
		}
		const node = child;
		const tag = node.tagName.toUpperCase();
		if (DROPPED_TAGS.has(tag)) {
			node.remove();
			continue;
		}
		cleanChildren(node);
		if (!ALLOWED_TAGS.has(tag)) {
			node.replaceWith(...node.childNodes);
			continue;
		}
		for (const attr of [...node.attributes]) if (!keepAttribute(node, attr)) node.removeAttribute(attr.name);
		if (tag === "A" && !node.getAttribute("href")?.startsWith("#")) {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noreferrer noopener");
		}
	}
}

export function sanitize(markup: string): string {
	const template = document.createElement("template");
	template.innerHTML = markup;
	cleanChildren(template.content);
	return template.innerHTML;
}

export function LineStats({ stats, class: cls = "" }: { stats: Partial<Stats> | undefined; class?: string }): VNode | null {
	if (!stats || (!stats.added && !stats.removed)) return null;
	return html`<span class=${`line-stats ${cls}`}><span class="plus">+<${TweenText} value=${stats.added ?? 0} /></span><span class="minus">−<${TweenText} value=${stats.removed ?? 0} /></span></span>`;
}

export function MonoBadge({ session, large = false, live = large }: { session: Session | undefined; large?: boolean; live?: boolean }): VNode {
	const busy = live && session?.status === "working";
	const letter = sessionName(session).trim().charAt(0) || "?";
	return html`<span class=${`mono-badge ${large ? "lg" : ""} ${busy ? "pulse" : ""} ${session?.online === false ? "dim" : ""}`} style=${`--c:${colorOf(session)}`}>${letter}</span>`;
}

export function SessionChip({ session, id, on, onClick, showStatus = false, static: isStatic = false }: { session?: Session; id?: string; on?: boolean; onClick?: (event: MouseEvent) => void; showStatus?: boolean; static?: boolean }): VNode {
	const s = session ?? sessionOf(id);
	if (!s) return html`<span class="chip static offline"><span class="dot dim"></span>${id ?? "hub"}</span>`;
	return html`<button
		class=${`chip ${on ? "on" : ""} ${s.online ? "" : "offline"} ${isStatic ? "static" : ""}`}
		style=${`--c:${s.color?.hex}`}
		onClick=${onClick}
		title=${`${sessionName(s)} · ${s.color?.name ?? ""} · ${s.cwd ?? ""}`}
	>
		<${MonoBadge} session=${s} live=${showStatus} />
		${sessionName(s)} ${showStatus ? html`<span class="faint tiny">${s.status}</span>` : null}
	</button>`;
}

const ZERO_VALUES = new Set(["0", "0%", "–", "-", "$0.00", "$0.0000", "0ms", "?"]);

export function Stat({ value, label, tone, count = true }: { value: string | number | undefined | null; label: string; tone?: string; count?: boolean }): VNode {
	const text = String(value ?? "–");
	const zero = ZERO_VALUES.has(text);
	return html`<div class=${`stat ${zero ? "zero" : tone ? `tone-${tone}` : ""}`}><div class="stat-v"><${TweenText} value=${text} count=${count} /></div><div class="stat-k">${label}</div></div>`;
}

export function Status({ value }: { value: string | undefined }): VNode {
	return html`<span class=${`status ${value}`}>${value}</span>`;
}

export function Empty({ icon = "✦", title, children }: { icon?: string; title: string; children?: ComponentChildren }): VNode {
	return html`<div class="empty">
		<div class="empty-orb">${icon}</div>
		<div style="font-family:var(--font-display);font-size:17px;color:var(--ink)">${title}</div>
		<div class="small" style="margin-top:6px">${children}</div>
	</div>`;
}

export function Chevron({ open }: { open: boolean }): VNode {
	return html`<span class=${`chev ${open ? "open" : ""}`} aria-hidden="true">▸</span>`;
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (value: boolean) => void; label?: ComponentChildren }): VNode {
	return html`<label class="row" style="cursor:pointer;gap:10px">
		<span class=${`switch ${on ? "on" : ""}`} onClick=${(e: MouseEvent) => (e.preventDefault(), onChange(!on))}></span>
		${label ? html`<span class="small">${label}</span>` : null}
	</label>`;
}

export function Modal({ onClose, children, width }: { onClose: () => void; children?: ComponentChildren; width?: number }): VNode {
	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") onClose();
		};
		addEventListener("keydown", onKey);
		return () => removeEventListener("keydown", onKey);
	}, []);
	return html`<div class="modal-backdrop" onClick=${(e: MouseEvent) => e.target === e.currentTarget && onClose()}>
		<div class="card glossy modal" style=${width ? `width:min(${width}px, calc(100vw - 32px))` : ""}>${children}</div>
	</div>`;
}

export function isTyping(event: Event): boolean {
	const el = event.target;
	return el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

export function valueOf(event: Event): string {
	const target = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
	return target?.value ?? "";
}

export function checkedOf(event: Event): boolean {
	const target = event.target as HTMLInputElement | null;
	return Boolean(target?.checked);
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
