import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEnv } from "../src/config.js";
import { costOf } from "../src/usage.js";

describe("settings", () => {
  it("treat an empty number as unset, so it keeps its default instead of meaning 0", () => {
    const env = parseEnv({ DAILY_MESSAGE_LIMIT: "", WEB_PORT: " ", USAGE_ALERT_DAILY_TOTAL: "", FRIDAY_AI_TIMEOUT_SECONDS: "" });
    assert.deepEqual([env.DAILY_MESSAGE_LIMIT, env.WEB_PORT, env.USAGE_ALERT_DAILY_TOTAL, env.FRIDAY_AI_TIMEOUT_SECONDS], [50, 3210, 20, 600]);
    assert.equal(parseEnv({ DAILY_MESSAGE_LIMIT: "0" }).DAILY_MESSAGE_LIMIT, 0, "an explicit 0 still means unlimited");
    assert.equal(parseEnv({ FRIDAY_SUMMARY_MODEL: "" }).FRIDAY_SUMMARY_MODEL, "", "empty text settings keep their meaning");
  });
});

describe("prices", () => {
  const million = { input: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1e6, webSearches: 0 };

  it("follow the model's family, so a newer version isn't priced as another model", () => {
    assert.equal(costOf("claude-fable-5-2", million), 60);
    assert.equal(costOf("claude-fable-6", million), 60);
    assert.equal(costOf("claude-opus-6", million), costOf("claude-opus-5-5", million));
    assert.equal(costOf("claude-haiku-5-5-20261201", million).toFixed(2), "0.60");
    assert.equal(costOf("claude-sonnet-5-5[1m]", million), 12);
  });

  it("use Opus for a model of no known family, and say so once in the log", (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    assert.equal(costOf("mystery-model-1", million), costOf("claude-opus-5-5", million));
    costOf("mystery-model-1", million);
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(String(warnings.mock.calls[0].arguments[0]), /mystery-model-1/);
  });
});
