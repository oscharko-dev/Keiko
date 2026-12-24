// Upgrade lab (#4956), shared session helpers: the closed proxy every sandboxed process gets. It
// refuses every destination and counts the attempts, so a run can show that Keiko reached nothing
// beyond loopback. It keeps no host names, no paths and no bodies: only counts. It sees only
// clients that honour a proxy setting (Keiko's own requests through KEIKO_HTTP(S)_PROXY, Chromium's
// through its launch option, and programs that read HTTP(S)_PROXY); a client that ignores those is
// not seen.
import { once } from "node:events";
import { createServer } from "node:http";

export async function startDenyProxy({ host = "127.0.0.1" } = {}) {
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    response.writeHead(403, { connection: "close" }).end();
  });
  // A tunnel socket is not one of the server's connections: it is tracked, so `close()` ends a
  // half-open client too, and a reset of it never ends the run.
  const tunnels = new Set();
  server.on("connect", (_request, socket) => {
    attempts += 1;
    tunnels.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => tunnels.delete(socket));
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  server.listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://${host}:${String(port)}`,
    attempts: () => attempts,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections();
        for (const socket of tunnels) socket.destroy();
        server.close(() => resolveClose());
      }),
  };
}
