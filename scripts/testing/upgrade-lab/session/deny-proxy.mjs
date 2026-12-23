// Upgrade lab (#4956), shared session helpers: the closed proxy every sandboxed process gets. It
// refuses every destination and counts the attempts, so a run can show that Keiko reached nothing
// beyond loopback. It keeps no host names, no paths and no bodies: only counts.
import { once } from "node:events";
import { createServer } from "node:http";

export async function startDenyProxy({ host = "127.0.0.1" } = {}) {
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    response.writeHead(403, { connection: "close" }).end();
  });
  server.on("connect", (_request, socket) => {
    attempts += 1;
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
        server.close(() => resolveClose());
      }),
  };
}
