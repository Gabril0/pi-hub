import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HubConfig, Task } from "../hub/types.ts";
import { HUB_VERSION } from "../hub/version.ts";
import type { LineComment } from "./llm";

export const HUB_DIR = process.env.PI_HUB_DIR || join(homedir(), ".pi", "agent", "hub");
export const HUB_PORT = Number(process.env.PI_HUB_PORT || 4747);
export const HUB_BASE = `http://127.0.0.1:${HUB_PORT}`;

const SERVER_SCRIPT = fileURLToPath(new URL("../hub/server.ts", import.meta.url));

export type ChannelMessage =
	| { type: "review_decision"; reviewId: string; decision: "approved" | "denied" | "cancelled"; comment?: string; lineComments?: LineComment[]; content?: string }
	| { type: "review_ask" | "review_revise"; reviewId: string; text: string; lineComments?: LineComment[] }
	| { type: "review_explain" | "changeset_explain"; id: string; reasons?: string[] }
	| { type: "answer"; questionId: string; text?: string }
	| { type: "user_message"; text: string; deliverAs?: "steer" | "followUp"; messageId?: string }
	| { type: "agent_message"; from: string; fromName?: string; body: string }
	| { type: "task_assigned"; task: Task }
	| { type: "task_unblocked"; task: Task; unblockedBy: Task }
	| { type: "abort" | "summarize" }
	| { type: "trust"; mode?: "review" | "auto" }
	| { type: "lookahead"; depth?: number }
	| { type: "config"; config?: Partial<HubConfig> }
	| { type: "review_feedback"; text: string }
	| { type: "mode"; mode?: string }
	| { type: "rename"; name: string }
	| { type: "workspace_slot"; slot?: { ordinal: number; of: number } | null }
	| { type: "model"; model?: string };

function errorField(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null || !("error" in data)) return undefined;
	return typeof data.error === "string" ? data.error : undefined;
}

function sleep(ms: number) {
	return new Promise((r) => setTimeout(r, ms).unref?.());
}

function nodeExecutable(): string {
	const exe = basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(exe)) return process.execPath;
	return "node";
}

export class HubClient {
	private token = "";
	private readyPromise: Promise<boolean> | undefined;
	private channelAbort: AbortController | undefined;
	private stopped = false;
	private versionChecked = false;
	private queue: Record<string, unknown>[] = [];
	private flushTimer: NodeJS.Timeout | undefined;
	connected = false;

	private readonly sessionId: string;
	private readonly onMessage: (message: ChannelMessage) => void;
	private readonly onReconnect: () => Promise<void>;

	constructor(sessionId: string, onMessage: (message: ChannelMessage) => void, onReconnect: () => Promise<void>) {
		this.sessionId = sessionId;
		this.onMessage = onMessage;
		this.onReconnect = onReconnect;
	}

	get base() {
		return HUB_BASE;
	}


	private loadToken() {
		const file = join(HUB_DIR, "token");
		if (existsSync(file)) this.token = readFileSync(file, "utf8").trim();
	}

	private async health(): Promise<{ build?: string; version?: number } | undefined> {
		try {
			const res = await fetch(`${HUB_BASE}/api/health`, { signal: AbortSignal.timeout(800) });
			return res.ok ? ((await res.json()) as { build?: string; version?: number }) : undefined;
		} catch {
			return undefined;
		}
	}

	private async healthy(): Promise<boolean> {
		return Boolean(await this.health());
	}

	private async replaceOutdatedHub() {
		if (this.versionChecked) return;
		const status = await this.health();
		if (!status) return;
		this.versionChecked = true;
		if ((status.version ?? 0) >= HUB_VERSION) return;
		this.loadToken();
		try {
			await fetch(`${HUB_BASE}/api/shutdown`, { method: "POST", headers: { "x-hub-token": this.token }, signal: AbortSignal.timeout(1500) });
		} catch {}
		for (let i = 0; i < 20 && (await this.healthy()); i++) await sleep(100);
	}

	private startServer() {
		if (process.env.PI_HUB_NO_AUTOSTART === "1") return;
		mkdirSync(HUB_DIR, { recursive: true });
		const log = openSync(join(HUB_DIR, "hub.stdout.log"), "a");
		const child = spawn(nodeExecutable(), [SERVER_SCRIPT], {
			detached: true,
			stdio: ["ignore", log, log],
			windowsHide: true,
			env: { ...process.env, PI_HUB_DIR: HUB_DIR, PI_HUB_PORT: String(HUB_PORT) },
		});
		child.on("error", () => {});
		child.unref();
		closeSync(log);
	}

	ready(): Promise<boolean> {
		if (!this.readyPromise) {
			this.readyPromise = (async () => {
				if (process.env.PI_HUB_NO_RESTART !== "1") await this.replaceOutdatedHub();
				if (!(await this.healthy())) {
					this.startServer();
					for (let i = 0; i < 40 && !(await this.healthy()); i++) await sleep(150);
				}
				this.loadToken();
				const ok = Boolean(this.token) && (await this.healthy());
				if (!ok) this.readyPromise = undefined;
				return ok;
			})();
		}
		return this.readyPromise;
	}

	async request<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		if (!(await this.ready())) throw new Error("pi hub unavailable");
		const res = await fetch(`${HUB_BASE}${path}`, {
			method,
			headers: { "content-type": "application/json", "x-hub-token": this.token },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal,
		});
		const data: unknown = await res.json().catch(() => ({}));
		if (!res.ok) throw Object.assign(new Error(errorField(data) ?? `hub ${res.status}`), { status: res.status });
		return data as T;
	}

	post<T = unknown>(path: string, body?: unknown, signal?: AbortSignal) {
		return this.request<T>("POST", path, body ?? {}, signal);
	}

	get<T = unknown>(path: string) {
		return this.request<T>("GET", path);
	}

	event(event: Record<string, unknown>) {
		this.queue.push(event);
		if (this.queue.length > 500) this.queue.splice(0, this.queue.length - 500);
		if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 250);
	}

	async flush() {
		this.flushTimer = undefined;
		if (!this.queue.length) return;
		const events = this.queue;
		this.queue = [];
		try {
			await this.post(`/api/sessions/${encodeURIComponent(this.sessionId)}/events`, { events });
		} catch {
			if (!this.stopped) this.queue.unshift(...events.slice(-200));
		}
	}

	async openChannel(register: () => Promise<void>) {
		this.stopped = false;
		let delay = 500;
		while (!this.stopped) {
			try {
				const controller = new AbortController();
				this.channelAbort = controller;
				await register();
				if (this.stopped || controller.signal.aborted) break;
				const res = await fetch(`${HUB_BASE}/api/sessions/${encodeURIComponent(this.sessionId)}/channel`, {
					headers: { "x-hub-token": this.token, accept: "text/event-stream" },
					signal: controller.signal,
				});
				if (!res.ok || !res.body) throw new Error(`channel ${res.status}`);
				this.connected = true;
				delay = 500;
				void this.onReconnect().catch(() => {});
				void this.flush();
				const decoder = new TextDecoder();
				let buffer = "";
				const reader = res.body.getReader();
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					let index = buffer.indexOf("\n\n");
					while (index !== -1) {
						const frame = buffer.slice(0, index);
						buffer = buffer.slice(index + 2);
						const data = frame
							.split("\n")
							.filter((line) => line.startsWith("data:"))
							.map((line) => line.slice(5).trimStart())
							.join("\n");
						if (data) {
							try {
								this.onMessage(JSON.parse(data) as ChannelMessage);
							} catch {}
						}
						index = buffer.indexOf("\n\n");
					}
				}
			} catch {}
			this.connected = false;
			if (this.stopped) break;
			this.readyPromise = undefined;
			await sleep(delay);
			delay = Math.min(delay * 2, 5000);
		}
	}

	async close() {
		this.stopped = true;
		await this.flush().catch(() => {});
		this.channelAbort?.abort();
	}
}
