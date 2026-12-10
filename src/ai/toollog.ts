/**
 * Tools whose results are someone's own data or private business: their Google, Spotify, Shopee and Hevy data (group
 * workouts included), onehub's figures, the devices at home, memories, and errands (a stranger's number, the brief,
 * what they wrote). They stay out of the server logs, as the privacy policy says.
 */
const PRIVATE = /^(google|spotify|shopee|hevy|group_workout|onehub|smartlife)_|^(remember|forget|start_errand|errand_reply|list_errands|end_errand|ask_requester|finish_errand)$/;

/** One log line per tool call. */
export function logTool(label: string, name: string, result: { content: string; isError: boolean }): void {
  const detail = PRIVATE.test(name) ? "" : `: ${result.content.slice(0, 200)}`;
  console.log(`[${label}] tool ${name}${result.isError ? " ERROR" : ""}${detail}`);
}
