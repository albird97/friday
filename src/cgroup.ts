import fs from "node:fs";
import path from "node:path";

// Linux systemd cgroup v2 memory accounting for the whole service (Node + any child Claude Code processes).
// On macOS or outside cgroup v2 every field is null, and callers fall back to Node's own process.memoryUsage().rss.

export type CgroupMemory = {
  /** Whole-service RAM currently used (cgroup memory.current). */
  current: number | null;
  /** Highest RAM used since the service started (cgroup memory.peak). */
  peak: number | null;
  /** The systemd cap (cgroup memory.max); null when unlimited ("max"). */
  limit: number | null;
};

function readBytes(file: string): number | null {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    return /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/** Resolves this process's cgroup v2 directory, or null when not inside one. */
export function cgroupDir(procCgroup = "/proc/self/cgroup", root = "/sys/fs/cgroup"): string | null {
  try {
    const own = fs
      .readFileSync(procCgroup, "utf8")
      .split("\n")
      .find((line) => line.startsWith("0::"));
    return own ? path.join(root, own.slice(3)) : null;
  } catch {
    return null;
  }
}

/** Current, peak and cap memory of the whole systemd service (Node + child processes). */
export function readCgroupMemory(dir = cgroupDir()): CgroupMemory {
  if (!dir) return { current: null, peak: null, limit: null };
  return {
    current: readBytes(path.join(dir, "memory.current")),
    peak: readBytes(path.join(dir, "memory.peak")),
    limit: readBytes(path.join(dir, "memory.max")),
  };
}
