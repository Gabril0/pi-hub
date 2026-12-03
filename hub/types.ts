export type CollectionName = "sessions" | "reviews" | "changesets" | "inbox" | "tasks" | "testRuns" | "prs" | "results" | "messages" | "repos" | "notes" | "graphLinks";

export interface Usage {
	cost: number;
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	context?: number;
}

export interface ModelInfo {
	id: string;
	name?: string;
	provider?: string;
	reasoning?: boolean;
}

export interface ProgressStep {
	title: string;
	status: "pending" | "active" | "done" | "blocked" | string;
}

export interface SessionColor {
	name: string;
	hex: string;
}

export interface TestSummary {
	passed: number;
	failed: number;
	skipped: number;
	total?: number;
	todo?: number;
}

export interface LastTest {
	id: string;
	status: string;
	summary?: TestSummary;
	at: number;
}

export interface Session {
	id: string;
	name?: string;
	cwd?: string;
	repo?: string;
	repoRoot?: string;
	isGitRepo?: boolean;
	branch?: string;
	pid?: number | string;
	host?: string;
	platform?: string;
	tmuxPane?: string;
	tmuxSocket?: string;
	termProgram?: string;
	model?: string;
	models?: ModelInfo[];
	modelChoice?: string;
	modelError?: string;
	sessionFile?: string;
	piSessionId?: string;
	reviewMode?: "gate" | "checkpoint";
	context?: { tokens?: number; percent?: number; window?: number } | null;
	online?: boolean;
	status?: string;
	color?: SessionColor;
	createdAt?: number;
	updatedAt?: number;
	lastSeen?: number;
	lastActivity?: number;
	lastMessage?: string;
	lastError?: string;
	lastTool?: { name: string; summary?: string; at: number };
	lastTest?: LastTest;
	currentPrompt?: string;
	runStartedAt?: number;
	runTurns?: number;
	runStartCost?: number;
	turns?: number;
	usage?: Usage;
	usageByModel?: Record<string, Usage>;
	progress?: { steps: ProgressStep[]; note?: string; at: number };
	summary?: { text: string; at: number };
	recentErrors?: { toolName?: string; text?: string; at?: number }[];
	flags?: { stuck?: number; stalled?: number; budget?: number };
	trust?: "review" | "auto";
	trustUntil?: number;
	trustMinutes?: number;
	bufferDepth?: number;
	filesTouched?: string[];
	watchedPRs?: { repo: string; number: number }[];
	note?: string;
	workspaceOrdinal?: number;
}

export interface Revision {
	n: number;
	content?: string;
	note?: string;
	by?: string;
	at: number;
}

export interface ChatEntry {
	role: "you" | "user" | "agent" | "system" | string;
	text: string;
	at: number;
	revision?: number;
	kind?: string;
	lineComments?: LineComment[];
}

export interface LineComment {
	path?: string;
	line: number;
	side?: "old" | "new";
	text: string;
}

export interface Conflict {
	sessionId: string;
	name: string | undefined;
	color?: SessionColor;
	reviewId?: string;
	at?: number;
}

export interface LineStats {
	added: number;
	removed: number;
}

export interface Evidence {
	status: "queued" | "running" | "covered" | "passed" | "failed" | "error" | "skipped";
	command?: string;
	revision?: number;
	at?: number;
	summary?: TestSummary;
	newFailures?: string[];
	testRunId?: string;
	timedOut?: boolean;
	error?: string;
	reason?: string;
	coveredBy?: string;
	scope?: "focused";
	focus?: string[];
}

export interface Risk {
	level: "low" | "medium" | "high";
	score: number;
	reasons: string[];
}

export interface Explanation {
	status: "drawing" | "ready" | "failed" | "pending" | "error" | "skipped";
	why?: string;
	mermaid?: string;
	fallback?: string;
	title?: string;
	summary?: string;
	error?: string;
	source?: string;
	revision?: number;
	reasons?: string[];
	at?: number;
}

export interface Review {
	id: string;
	sessionId: string;
	toolCallId?: string;
	tool: string;
	path: string;
	absPath: string;
	isNew?: boolean;
	snippetOnly?: boolean;
	oldContent?: string;
	finalContent?: string;
	stats?: LineStats;
	intent?: string;
	step?: string;
	revisions: Revision[];
	chat: ChatEntry[];
	conflicts?: Conflict[];
	reason?: string;
	status: "pending" | "thinking" | "buffered" | "approved" | "denied" | "cancelled" | "stale";
	auto?: string;
	lockedBy?: string;
	taskId?: string;
	createdAt: number;
	updatedAt?: number;
	decidedAt?: number;
	comment?: string;
	lineComments?: LineComment[];
	partial?: boolean;
	applied?: boolean;
	applyError?: string;
	cancelReason?: string;
	evidence?: Evidence;
	risk?: Risk;
	explain?: Explanation;
	contentDropped?: boolean;
	note?: string;
}

export interface ChangedFile {
	path: string;
	absPath: string;
	status?: "added" | "modified" | "deleted" | string;
	before?: string | null;
	after?: string | null;
	added?: number;
	removed?: number;
	binary?: boolean;
	tooLarge?: boolean;
	reverted?: boolean;
}

export interface Changeset {
	id: string;
	sessionId: string;
	kind: "bash" | "turn";
	title: string;
	root?: string;
	command?: string;
	files: ChangedFile[];
	stats: LineStats;
	status: "open" | "kept" | "reverted" | "partial" | "sent_back" | string;
	taskId?: string;
	createdAt: number;
	updatedAt?: number;
	decidedAt?: number;
	comment?: string;
	evidence?: { testRunId?: string; command?: string };
	testRunId?: string;
	explain?: Explanation;
	feedback?: { text: string; lineComments: LineComment[]; at: number }[];
	outcomes?: { path: string; result: string }[];
}

export interface InboxItem {
	id: string;
	kind: string;
	sessionId?: string;
	refId?: string;
	title: string;
	body?: string;
	path?: string;
	options?: string[];
	answer?: string;
	resolved: boolean;
	resolvedAt?: number;
	outcome?: string;
	priority: "now" | "fyi";
	createdAt: number;
	updatedAt?: number;
	command?: string;
}

export interface TaskNote {
	text: string;
	by: string;
	at: number;
}

export interface Task {
	id: string;
	title: string;
	description?: string;
	status: "todo" | "doing" | "review" | "blocked" | "done";
	owner?: string;
	deps?: string[];
	notes?: TaskNote[];
	learned?: TaskNote[];
	links?: string[];
	repoRoot?: string;
	branch?: string;
	path?: string;
	model?: string;
	waitingFor?: string;
	worktree?: { path: string; branch: string; repoRoot: string };
	createdAt: number;
	updatedAt?: number;
	doneAt?: number;
}

export interface ParsedTest {
	name: string;
	status: "passed" | "failed" | "skipped" | "todo" | string;
	durationMs?: number;
	output?: string;
	file?: string;
}

export interface TestRun {
	id: string;
	sessionId?: string;
	cwd?: string;
	command: string;
	source?: "agent" | "hub" | "sandbox" | "changeset" | string;
	status: "running" | "passed" | "failed" | "error" | "cancelled" | string;
	startedAt?: number;
	createdAt: number;
	updatedAt?: number;
	durationMs?: number;
	exitCode?: number | null;
	framework?: string;
	summary?: TestSummary;
	tests?: ParsedTest[];
	testCount?: number;
	outputTail?: string;
	changeMark?: number;
	newFailures?: string[];
	fixed?: string[];
	flaky?: string[];
	reviewId?: string;
	changesetId?: string;
	taskId?: string;
	detail?: boolean;
}

export interface PrCheck {
	name: string;
	state: "passed" | "failed" | "pending";
	url?: string;
}

export interface PrLabel {
	name: string;
	color?: string;
}

export interface PullRequest {
	id: string;
	repo: string;
	number: number;
	title: string;
	url: string;
	state: "OPEN" | "MERGED" | "CLOSED" | string;
	isDraft?: boolean;
	reviewDecision?: string;
	mergeable?: string;
	head?: string;
	base?: string;
	mergedAt?: string;
	openedAt?: string | number;
	closedAt?: string;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	author?: string;
	labels?: PrLabel[];
	ghUpdatedAt?: string;
	checks?: PrCheck[];
	checksState?: "passed" | "failed" | "pending" | "none";
	sessionId?: string;
	sessionIds?: string[];
	watched?: boolean;
	lastPolled?: number;
	createdAt?: number;
	updatedAt?: number;
	taskId?: string;
}

export interface RunResult {
	id: string;
	sessionId: string;
	prompt?: string;
	text: string;
	error?: string;
	cost?: number;
	turns?: number;
	durationMs?: number;
	files?: string[];
	taskId?: string;
	createdAt: number;
	updatedAt?: number;
}

export interface AgentMessage {
	id: string;
	from: string;
	to: string;
	fromName?: string;
	toName?: string;
	body?: string;
	text?: string;
	deliverAs?: string;
	createdAt: number;
	updatedAt?: number;
}

export interface Repo {
	id: string;
	root: string;
	name: string;
	source?: "manual" | "agent" | string;
	description?: string;
	status: "scanning" | "ready" | "error" | string;
	error?: string;
	files?: number;
	truncated?: boolean;
	scannedAt?: number;
	createdAt: number;
	updatedAt?: number;
}

export interface NoteStale {
	since: number;
	reviewId?: string;
	changesetId?: string;
	path?: string;
}

export interface Note {
	id: string;
	target: string;
	text: string;
	by?: string;
	byName?: string;
	author?: "agent" | "user" | string;
	sessionId?: string;
	kind?: "note" | "diagram" | string;
	mermaid?: string;
	diagram?: string;
	taskId?: string;
	reviewId?: string;
	stale?: NoteStale;
	confirmedAt?: number;
	createdAt: number;
	updatedAt?: number;
}

export interface GraphLink {
	id: string;
	from: string;
	to: string;
	label?: string;
	by?: string;
	byName?: string;
	author?: "agent" | "user" | string;
	sessionId?: string;
	taskId?: string;
	createdAt: number;
	updatedAt?: number;
}

export interface Collections {
	sessions: Session;
	reviews: Review;
	changesets: Changeset;
	inbox: InboxItem;
	tasks: Task;
	testRuns: TestRun;
	prs: PullRequest;
	results: RunResult;
	messages: AgentMessage;
	repos: Repo;
	notes: Note;
	graphLinks: GraphLink;
}

export interface SessionEvent {
	id: string;
	at: number;
	kind: string;
	text?: string;
	toolName?: string;
	toolCallId?: string;
	reviewId?: string;
	changesetId?: string;
	testRunId?: string;
	error?: string;
}

export type StoreMessage =
	| { t: "upsert"; coll: CollectionName; item: Collections[CollectionName] }
	| { t: "patch"; coll: CollectionName; id: string; fields: Record<string, unknown>; unset?: string[] }
	| { t: "remove"; coll: CollectionName; id: string }
	| { t: "event"; coll?: undefined; sessionId: string; event: SessionEvent }
	| { t: "config"; coll?: undefined; config: HubConfig };

export interface AutoApproveRule {
	glob: string;
	tool?: string;
	session?: string;
}

export interface HubConfig {
	notifications: {
		enabled: boolean;
		sound: boolean;
		desktop?: boolean;
		digest: boolean;
		kinds: Record<string, boolean>;
	};
	review: {
		autoApprove: AutoApproveRule[];
		contextLines: number;
		explainDiagrams: boolean;
		lookahead: boolean;
		adaptiveBuffer: boolean;
		testEvidence: boolean;
		testTimeoutSeconds: number;
		testConcurrency: number;
		focusedTests: boolean;
		earnedTrust: { enabled: boolean; maxLines: number; minDecisions: number; minRate: number };
	};
	summaries: { onAgentEnd: boolean; minTurns: number };
	prPollSeconds: number;
	prStaleDays: number;
	openBrowserOnReview: boolean;
	piCommand: string;
	models: { default: string };
	budget: { perRun: number; stop: boolean };
	stallMinutes: number;
}
