export interface TaskKnowledge {
	added?: number;
	errors?: string[];
	recorded?: number;
}

export function taskUpdateText(task: { id: string; status: string; waitingFor?: string }, knowledge?: TaskKnowledge): string {
	const lines = [`${task.id} is now ${task.status}.`];
	if (task.status === "review" && task.waitingFor) lines.push(`It waits for the user's OK because ${task.waitingFor}. Run the tests so the task can close on its own next time.`);
	if (knowledge?.added) lines.push(`Recorded ${knowledge.added} item${knowledge.added === 1 ? "" : "s"} on the knowledge graph.`);
	for (const error of knowledge?.errors ?? []) lines.push(`Not recorded: ${error}`);
	if (["review", "done"].includes(task.status) && knowledge && !knowledge.recorded) {
		lines.push("Nothing is on the knowledge graph for this task yet. Call hub_tasks update again with learned, and links if systems talk to each other, so the user and other agents can see what you found.");
	}
	return lines.join("\n");
}
