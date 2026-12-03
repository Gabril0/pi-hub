import { canonicalPath } from "../hub/paths.ts";

export interface KnowledgeBrief {
	text: string;
	notes: Array<{ id?: string; where: string; text: string; by?: string; fromUser?: boolean; stale?: boolean }>;
	contracts?: string[];
}

export type BriefRequest = (url: string, signal: AbortSignal) => Promise<Partial<KnowledgeBrief>>;

export interface BriefOptions {
	timeoutMs?: number;
	retryDelayMs?: number;
	session?: string;
}

async function attempt(request: BriefRequest, url: string, timeoutMs: number): Promise<Partial<KnowledgeBrief>> {
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`timed out after ${timeoutMs}ms`));
			controller.abort();
		}, timeoutMs);
	});
	try {
		return await Promise.race([request(url, controller.signal), expired]);
	} finally {
		clearTimeout(timer);
	}
}

export async function loadKnowledgeBrief(request: BriefRequest, path: string, report: (text: string) => void, { timeoutMs = 5000, retryDelayMs = 200, session }: BriefOptions = {}): Promise<KnowledgeBrief> {
	const url = `/api/knowledge/brief?path=${encodeURIComponent(canonicalPath(path))}${session ? `&session=${encodeURIComponent(session)}` : ""}`;
	try {
		const brief = await attempt(request, url, timeoutMs).catch(async () => {
			await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
			return attempt(request, url, timeoutMs);
		});
		return { text: brief.text ?? "", notes: brief.notes ?? [], contracts: brief.contracts ?? [] };
	} catch (error) {
		report(`knowledge brief failed: ${error instanceof Error ? error.message : String(error)}`);
		return { text: "", notes: [] };
	}
}
