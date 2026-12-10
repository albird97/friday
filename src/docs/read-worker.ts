import { parentPort } from "node:worker_threads";
import { extractDocx, extractXlsx } from "./read.js";

// The thread src/docs/read.ts reads Office attachments in, so a huge or crafted one can only exhaust this thread's heap
// and time. It says when it's ready (so a worker that can't even load is told apart), reads one file and is ended.

parentPort!.once("message", async ({ kind, data }: { kind: "xlsx" | "docx"; data: Uint8Array }) => {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const text = kind === "xlsx" ? await extractXlsx(buffer) : extractDocx(buffer);
  parentPort!.postMessage({ text });
});
parentPort!.postMessage({ ready: true });
