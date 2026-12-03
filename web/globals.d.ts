interface DiffChange<T> {
	value: T;
	added?: boolean;
	removed?: boolean;
	count?: number;
}

interface DiffLibrary {
	diffArrays<T>(oldItems: T[], newItems: T[], options?: { comparator?: (left: T, right: T) => boolean }): DiffChange<T[]>[];
	diffChars(oldText: string, newText: string): DiffChange<string>[];
	diffWordsWithSpace(oldText: string, newText: string): DiffChange<string>[];
}

interface HighlightLibrary {
	getLanguage(name: string): unknown;
	highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
}

interface MarkedLibrary {
	parse(text: string, options?: { breaks?: boolean; gfm?: boolean }): string;
}

interface MermaidLibrary {
	initialize(config: Record<string, unknown>): void;
	render(id: string, source: string): Promise<{ svg: string; bindFunctions?: (element: Element) => void }>;
}

interface Window {
	Diff: DiffLibrary;
	hljs?: HighlightLibrary;
	marked?: MarkedLibrary;
	mermaid?: MermaidLibrary;
}
