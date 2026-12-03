import type { IncomingMessage, ServerResponse } from "node:http";
import type { PrRef } from "./github.ts";
import type { ChangedFile, LineComment, ModelInfo, ProgressStep } from "./types.ts";

export type Role = "human" | "agent" | "public";

export interface AgentEvent {
	kind: string;
	prompt?: string;
	toolName?: string;
	toolCallId?: string;
	summary?: string;
	isError?: boolean;
	text?: string;
	note?: string;
	error?: string;
	steps?: ProgressStep[];
	cost?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	model?: string;
	files?: string[];
	turns?: number;
	durationMs?: number;
}

export interface RequestBody {
	id?: string;
	sessionId?: string;
	text?: string;
	body?: string;
	title?: string;
	note?: string;
	comment?: string;
	lineComments?: LineComment[];
	path?: string;
	absPath?: string;
	oldContent?: string;
	newContent?: string;
	content?: string;
	mode?: string;
	cwd?: string;
	root?: string;
	repo?: string;
	from?: string;
	to?: string;
	taskId?: string;
	name?: string;
	model?: string;
	models?: ModelInfo[];
	modelPicked?: string;
	held?: boolean;
	error?: string;
	by?: string;
	question?: string;
	options?: string[];
	kind?: string;
	files?: (ChangedFile & { content?: string | null })[];
	deliverAs?: string;
	tool?: string;
	toolCallId?: string;
	target?: string;
	snippetOnly?: boolean;
	isNew?: boolean;
	intent?: string;
	reason?: string;
	prompt?: string;
	ok?: boolean;
	links?: unknown;
	learned?: unknown;
	notes?: unknown;
	worktree?: boolean;
	trust?: string;
	minutes?: number;
	summary?: string;
	role?: string;
	reviewMode?: string;
	refs?: PrRef[] | unknown;
	output?: string;
	outcome?: string;
	answer?: string;
	decision?: string;
	command?: string;
	exitCode?: number | null;
	events?: AgentEvent[];
	done?: boolean;
	delivered?: boolean;
	mermaid?: string;
	label?: string;
	status?: string;
	owner?: string;
	deps?: string[];
	description?: string;
	pid?: number | string;
	[field: string]: unknown;
}

export interface RouteContext {
	req: IncomingMessage;
	res: ServerResponse;
	url: URL;
	params: Record<string, string>;
	body: RequestBody;
	role: Role;
}

export type RouteHandler = (context: RouteContext) => unknown;

export interface Route {
	method: string;
	regex: RegExp;
	keys: string[];
	handler: RouteHandler;
	agent: boolean;
}

export interface ChannelMessage {
	type: string;
	[field: string]: unknown;
}
