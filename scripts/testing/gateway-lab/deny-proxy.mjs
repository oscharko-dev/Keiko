// Gateway lab (#4877): the "no direct internet" side. A forward proxy on loopback that refuses
// every destination and records each one. Keiko and every client the lab starts get it as their
// proxy, with only the gateway's host in NO_PROXY, so a package path that does not use the gateway
// shows up here by host name instead of quietly reaching the public registry.
import { once } from "node:events";
import { createServer } from "node:http";
import { URL } from "node:url";

export async function startDenyProxy() {
  const attempts = [];
  const server = createServer((request, response) => {
    attempts.push({ kind: "http", target: hostOf(request.url ?? "") });
    response.writeHead(403, { connection: "close" }).end();
  });
  server.on("connect", (request, socket) => {
    attempts.push({ kind: "connect", target: (request.url ?? "").replace(/:\d+$/u, "") });
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${String(port)}`,
    attempts: () => attempts.slice(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function hostOf(raw) {
  return URL.canParse(raw) ? new URL(raw).hostname : "(relative)";
}
