/**
 * Imported after onehub-env.ts and before setup.ts by test/onehub-db.test.ts: a stand-in PostgreSQL server that logs
 * every statement it's sent and answers each with no rows, and that onehub's database URL points at.
 */
import net from "node:net";

export const fakePg = {
  queries: [] as string[],
  /** Closes the connection when a statement matching this arrives, like a database that restarts mid-query. */
  dropOn: undefined as RegExp | undefined,
  sockets: new Set<net.Socket>(),
};

const message = (type: string, body: Buffer) => {
  const out = Buffer.alloc(5 + body.length);
  out.write(type, 0);
  out.writeInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
};
const ready = () => message("Z", Buffer.from("I"));
const done = () => message("C", Buffer.from("SELECT 0\0"));
const cstring = (buf: Buffer, at = 0) => buf.subarray(at, buf.indexOf(0, at)).toString();

const server = net.createServer((socket) => {
  fakePg.sockets.add(socket);
  socket.on("close", () => fakePg.sockets.delete(socket));
  socket.on("error", () => {});
  let started = false;
  let buffer = Buffer.alloc(0);
  socket.on("data", (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);
    if (!started) {
      if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
      buffer = buffer.subarray(buffer.readInt32BE(0));
      started = true;
      const ok = Buffer.alloc(4);
      socket.write(Buffer.concat([message("R", ok), ready()]));
    }
    while (buffer.length >= 5 && buffer.length >= 1 + buffer.readInt32BE(1)) {
      const type = String.fromCharCode(buffer[0]);
      const body = buffer.subarray(5, 1 + buffer.readInt32BE(1));
      buffer = buffer.subarray(1 + buffer.readInt32BE(1));
      const sql = type === "Q" ? cstring(body) : type === "P" ? cstring(body, body.indexOf(0) + 1) : undefined;
      if (sql !== undefined) {
        fakePg.queries.push(sql);
        if (fakePg.dropOn?.test(sql)) {
          socket.destroy();
          return;
        }
      }
      // Simple queries, and the extended protocol's parse, bind, describe, execute and sync.
      if (type === "Q") socket.write(Buffer.concat([done(), ready()]));
      else if (type === "P") socket.write(message("1", Buffer.alloc(0)));
      else if (type === "B") socket.write(message("2", Buffer.alloc(0)));
      else if (type === "D") socket.write(message("n", Buffer.alloc(0)));
      else if (type === "E") socket.write(done());
      else if (type === "S") socket.write(ready());
      else if (type === "X") socket.end();
    }
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();
process.env.ONEHUB_DATABASE_URL = `postgres://friday:x@127.0.0.1:${(server.address() as net.AddressInfo).port}/onehub`;
