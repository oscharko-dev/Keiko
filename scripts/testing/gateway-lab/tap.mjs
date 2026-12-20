// A recording tap in front of the gateway: every lab client and Keiko itself reach the gateway only
// through it, so the lab sees which package reads the gateway served during a case without relying
// on gateway internals (Nexus refreshes an asset's "last downloaded" time only once per interval).
// It forwards the request unchanged, Host included, so the gateway writes its own links (tarball
// and wheel URLs) against the tap, and records only the method, the path and the status.
import { createServer, request as httpRequest } from "node:http";
import { URL } from "node:url";

function forwarder(upstream, records) {
  const record = (incoming, status) => {
    records.push({
      at: Date.now(),
      method: incoming.method ?? "",
      path: incoming.url ?? "",
      status,
    });
  };
  return (incoming, outgoing) => {
    const forwarded = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port === "" ? 80 : Number(upstream.port),
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (response) => {
        record(incoming, response.statusCode ?? 0);
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    forwarded.on("error", () => {
      record(incoming, 502);
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(forwarded);
  };
}

/** Successful reads since `since` whose path contains `fragment`. */
function servedCount(records, fragment, since) {
  return records.filter(
    (record) => record.at >= since && record.status === 200 && record.path.includes(fragment),
  ).length;
}

/** Gateway answers of 400 or above since `since`, by status, for a failed case's report. */
function refusalCounts(records, since) {
  const counts = {};
  for (const record of records) {
    if (record.at >= since && record.status >= 400)
      counts[record.status] = (counts[record.status] ?? 0) + 1;
  }
  return counts;
}

export async function startGatewayTap(gatewayUrl) {
  const upstream = new URL(gatewayUrl);
  if (upstream.protocol !== "http:") throw new Error("gateway-tap-needs-http");
  const records = [];
  const server = createServer(forwarder(upstream, records));
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("gateway-tap-no-address");
  return {
    url: `http://127.0.0.1:${String(address.port)}/`,
    served: (fragment, since) => servedCount(records, fragment, since),
    refusals: (since) => refusalCounts(records, since),
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}
