export interface ModelLike {
	provider: string;
	id: string;
	name?: string;
}

export interface RegistryLike<M extends ModelLike = ModelLike> {
	getAvailable(): M[];
}

export interface ModelOption {
	id: string;
	name: string;
}

export type ModelSwitch = { status: "unchanged" | "switched" } | { status: "failed"; message: string };

export function modelKey(model: ModelLike | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

export function listModels(registry: RegistryLike, limit = 200): ModelOption[] {
	try {
		const seen = new Set<string>();
		const options: ModelOption[] = [];
		for (const model of registry.getAvailable()) {
			const id = modelKey(model)!;
			if (seen.has(id)) continue;
			seen.add(id);
			options.push({ id, name: model.name || model.id });
		}
		return options.sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit);
	} catch {
		return [];
	}
}

export async function switchModel<M extends ModelLike>(registry: RegistryLike<M>, current: ModelLike | undefined, wanted: string, setModel: (model: M) => Promise<boolean>): Promise<ModelSwitch> {
	if (!wanted || modelKey(current) === wanted) return { status: "unchanged" };
	const model = registry.getAvailable().find((candidate) => modelKey(candidate) === wanted);
	if (!model) return { status: "failed", message: `${wanted} is not available to this agent` };
	if (!(await setModel(model))) return { status: "failed", message: `${wanted} has no API key configured` };
	return { status: "switched" };
}
