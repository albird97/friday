import "./setup.js";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { logTool } from "../src/ai/toollog.js";

describe("tool log lines", () => {
  it("keep private tool results out of the server log, and show the rest", () => {
    const log = mock.method(console, "log", () => {});
    try {
      const secret = "Rp 12.345.678 omzet / Sarah suka teh / +6285555555555";
      const hidden = ["onehub_query", "onehub_panel_run", "smartlife_devices", "remember", "forget", "start_errand", "errand_reply", "list_errands", "end_errand", "ask_requester", "finish_errand", "google_gmail_read", "hevy_workouts"];
      for (const name of hidden) logTool("Albert", name, { content: secret, isError: false });
      logTool("Albert", "create_reminder", { content: "Created reminder #3", isError: false });
      const lines = log.mock.calls.map((c) => String(c.arguments[0]));
      assert.deepEqual(lines.slice(0, hidden.length), hidden.map((name) => `[Albert] tool ${name}`));
      assert.equal(lines.at(-1), "[Albert] tool create_reminder: Created reminder #3");
    } finally {
      log.mock.restore();
    }
  });
});
