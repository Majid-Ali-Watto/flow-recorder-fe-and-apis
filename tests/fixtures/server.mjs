// Local test server used by the Chrome and Firefox end-to-end tests.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "site");

// ── Local test server (HTTP + WebSocket + SSE) ───────────────────────────────
export function startServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/login") {
      req.resume();
      res.writeHead(201, { "Content-Type": "application/json" });
      return res.end('{"ok":true,"session_id":"sess-secret"}');
    }
    if (url.pathname === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write('data: {"token":"sse-secret","n":1}\n\n');
      const t = setTimeout(() => res.write('event: tick\ndata: {"n":2}\n\n'), 200);
      req.on("close", () => clearTimeout(t));
      return;
    }
    if (url.pathname === "/old") {
      res.writeHead(302, { Location: "/data.json?moved=1" });
      return res.end();
    }
    const file = url.pathname === "/" || url.pathname === "/spa-route" ? "index.html" : url.pathname.slice(1);
    try {
      const body = readFileSync(join(SITE, file));
      const type = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" }[extname(file)] || "text/plain";
      res.writeHead(200, { "Content-Type": type, "Access-Control-Allow-Origin": "*" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const accept = createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const payload = Buffer.from('{"welcome":true,"token":"ws-secret"}');
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    socket.on("data", () => {}); // ignore client frames
  });
  return new Promise((res) =>
    server.listen(0, "127.0.0.1", () => res({ server, sockets, port: server.address().port })),
  );
}
