import assert from "node:assert/strict";
import type { Outbox } from "../src/types.js";
import { handleWeb } from "../src/web.js";

/** The start page link Friday sent for `provider` (/google, /spotify, /shopee), as a path. */
export function startPath(text: string, provider: string): string {
  const link = text.match(new RegExp(`https://friday\\.test(/oauth/${provider}/start/[\\w-]+)`));
  return link?.[1] ?? assert.fail(`no ${provider} link in ${text}`);
}

/** Opens that link and clicks through, as the person would: returns the provider's page it sends them to. */
export async function followLink(text: string, provider: string, outbox: Outbox): Promise<URL> {
  const start = startPath(text, provider);
  assert.equal((await handleWeb("GET", start, outbox)).status, 200);
  const go = await handleWeb("GET", start.replace("/start/", "/go/"), outbox);
  assert.equal(go.status, 303);
  return new URL(go.location ?? assert.fail("no redirect"));
}
