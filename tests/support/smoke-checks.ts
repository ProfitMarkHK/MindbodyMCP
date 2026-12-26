export function requireToolsForEveryClient(toolCounts: readonly number[]): void {
  const empty = toolCounts.flatMap((count, client) => (count > 0 ? [] : [client]));
  if (empty.length > 0) throw new Error(`No tools found for client ${empty.join(', ')}`);
}
