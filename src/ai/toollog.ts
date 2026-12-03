/** One log line per tool call. */
export function logTool(label: string, name: string, result: { content: string; isError: boolean }): void {
  // Someone's Google, Spotify, Shopee and Hevy data (group workouts included) stays out of the server logs, as the privacy policy says.
  const detail = /^(google|spotify|shopee|hevy|group_workout)_/.test(name) ? "" : `: ${result.content.slice(0, 200)}`;
  console.log(`[${label}] tool ${name}${result.isError ? " ERROR" : ""}${detail}`);
}
