import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

// Checks on how Friday is installed and run: its dependencies, the server scripts and the Docker image.

const ROOT = path.join(import.meta.dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** "8.22.2" → [8, 22, 2], ignoring any pre-release tag. */
const parts = (version: string) => version.split("-")[0].split(".").map(Number);
const below = (version: string, limit: string) => {
  const [a, b] = [parts(version), parts(limit)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

describe("dependencies", () => {
  const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { version: string }> };
  const installed = (name: string) =>
    Object.entries(lock.packages)
      .filter(([where]) => where === `node_modules/${name}` || where.endsWith(`/node_modules/${name}`))
      .map(([, pkg]) => pkg.version);

  it("ships no ws that a peer can exhaust with pongs (GHSA-37g9-w4hg-h9qr)", () => {
    const versions = installed("ws");
    assert.ok(versions.length > 0);
    assert.deepEqual(versions.filter((v) => parts(v)[0] === 8 && below(v, "8.22.3")), []);
  });

  it("keeps Baileys at the release Friday was tested with", () => {
    assert.deepEqual(installed("baileys"), ["7.0.0-rc14"]);
  });
});
