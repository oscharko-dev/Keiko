import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";

const JSON_GZIP_MIN_BYTES = 1024;

function acceptsGzip(acceptEncoding: string | readonly string[] | undefined): boolean {
  const value =
    typeof acceptEncoding === "string" ? acceptEncoding : (acceptEncoding ?? []).join(",");
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .some((item) => item === "gzip" || item.startsWith("gzip;"));
}

export function writeJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string | readonly string[]>> = {},
  compression: "negotiate" | "identity" = "negotiate",
): void {
  res.statusCode = status;
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, typeof value === "string" ? value : [...value]);
  }
  if (status === 204 || status === 304) {
    res.end();
    return;
  }
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (
    compression === "negotiate" &&
    payload.byteLength >= JSON_GZIP_MIN_BYTES &&
    acceptsGzip(req.headers["accept-encoding"])
  ) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    Readable.from(payload).pipe(createGzip()).pipe(res);
    return;
  }
  res.setHeader("Content-Length", payload.byteLength);
  res.end(payload);
}
