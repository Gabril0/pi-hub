export interface VNode {
	type: unknown;
	props: Record<string, unknown>;
	key?: unknown;
}

export type ComponentChild = VNode | string | number | bigint | boolean | null | undefined;
export type ComponentChildren = ComponentChild | ComponentChildren[];

export interface Ref<T> {
	current: T;
}

export type StateUpdater<S> = (value: S | ((previous: S) => S)) => void;
export type EffectCallback = () => void | (() => void);
export type Inputs = readonly unknown[];

export function html(strings: TemplateStringsArray, ...values: unknown[]): VNode;
export function h(type: unknown, props?: Record<string, unknown> | null, ...children: ComponentChildren[]): VNode;
export function render(vnode: ComponentChildren, parent: Element | DocumentFragment): void;

export class Component<P = Record<string, unknown>, S = Record<string, unknown>> {
	constructor(props?: P, context?: unknown);
	props: P;
	state: S;
	setState(update: Partial<S> | ((state: S, props: P) => Partial<S>), callback?: () => void): void;
	forceUpdate(callback?: () => void): void;
	render(props?: P, state?: S): ComponentChildren;
}

export interface Context<T> {
	Provider: unknown;
	Consumer: unknown;
	displayName?: string;
	value?: T;
}

export function createContext<T>(value: T): Context<T>;
export function useState<S>(initial: S | (() => S)): [S, StateUpdater<S>];
export function useState<S = undefined>(): [S | undefined, StateUpdater<S | undefined>];
export function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
export function useEffect(effect: EffectCallback, inputs?: Inputs): void;
export function useLayoutEffect(effect: EffectCallback, inputs?: Inputs): void;
export function useRef<T>(initial: T): Ref<T>;
export function useRef<T>(initial: T | null): Ref<T | null>;
export function useRef<T = undefined>(): Ref<T | undefined>;
export function useImperativeHandle<T>(ref: Ref<T>, create: () => T, inputs?: Inputs): void;
export function useMemo<T>(factory: () => T, inputs: Inputs): T;
export function useCallback<T extends (...args: never[]) => unknown>(callback: T, inputs: Inputs): T;
export function useContext<T>(context: Context<T>): T;
export function useDebugValue<T>(value: T, format?: (value: T) => unknown): void;
export function useErrorBoundary(callback?: (error: unknown) => void): [unknown, () => void];
