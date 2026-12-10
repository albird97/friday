import "./setup.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { config } from "../src/config.js";
import type { Outbox } from "../src/types.js";
import { startWeb } from "../src/web.js";

// No request to Friday's web port, however it ends, may stop Friday: it would take every chat down with it.

const outbox: Outbox = {
  async sendText() {},
  async sendFile() {},
  async sendImage() {},
  async typing() {},
  chatIdFor: (n) => `${n}@s.whatsapp.net`,
};

describe("a web request that goes wrong", () => {
  async function web(t: { after: (fn: () => void) => void }): Promise<number> {
    const saved = config.WEB_PORT;
    t.after(() => (config.WEB_PORT = saved));
    config.WEB_PORT = 0;
    const server = startWeb(outbox);
    t.after(() => server.close());
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }

  /** Starts a POST with a body it never finishes, then hangs up. */
  async function abandon(port: number, target: string): Promise<void> {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      `POST ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://127.0.0.1\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 1000\r\n\r\nabc`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
  }

  it("doesn't stop Friday when the sender hangs up halfway", async (t) => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    t.after(() => process.off("unhandledRejection", onRejection));
    t.mock.method(console, "error", () => {});
    const port = await web(t);

    for (const target of ["/onehub/notice", "/admin/login", "/admin/action", "/"]) await abandon(port, target);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(rejections, []);
    assert.equal((await fetch(`http://127.0.0.1:${port}/privacy`)).status, 200, "still answering");
  });

  it("answers 500 from every handler when the answer can't be written", async (t) => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    t.after(() => process.off("unhandledRejection", onRejection));
    const errors = t.mock.method(console, "error", () => {});
    const port = await web(t);

    // Any answer but a 500 fails to be written, the way a response does when its headers are bad.
    const writeHead = http.ServerResponse.prototype.writeHead;
    t.mock.method(http.ServerResponse.prototype, "writeHead", function (this: http.ServerResponse, status: number, ...rest: unknown[]) {
      if (status !== 500) throw new Error("can't write that");
      return (writeHead as (...args: unknown[]) => http.ServerResponse).call(this, status, ...rest);
    });

    for (const target of ["/onehub/notice", "/admin/login", "/privacy"]) {
      const res = await fetch(`http://127.0.0.1:${port}${target}`);
      assert.equal(res.status, 500, target);
      assert.doesNotMatch(await res.text(), /can't write that/, "the error stays in the log");
    }
    assert.deepEqual(rejections, []);
    assert.ok(errors.mock.calls.every((call) => !String(call.arguments.join(" ")).includes("at ")), "messages only, no stacks");
  });
});
