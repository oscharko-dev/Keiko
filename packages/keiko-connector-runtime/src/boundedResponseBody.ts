export interface BoundedBodyRead {
  readonly bodyText: string;
  readonly archiveBytes?: Uint8Array<ArrayBuffer>;
  readonly bodyBytes: number;
  readonly truncated: boolean;
}

function bodyCollector(
  binary: boolean,
  cap: number,
): {
  append: (chunk: Uint8Array) => void;
  finish: (bodyBytes: number, truncated: boolean) => BoundedBodyRead;
} {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let archive: Uint8Array<ArrayBuffer> | undefined;
  let offset = 0;
  let text = "";
  return {
    append: (chunk: Uint8Array): void => {
      if (!binary) {
        text += decoder.decode(chunk, { stream: true });
        return;
      }
      if (chunk.byteLength === 0) return;
      archive ??= new Uint8Array(cap);
      archive.set(chunk, offset);
      offset += chunk.byteLength;
    },
    finish: (bodyBytes: number, truncated: boolean): BoundedBodyRead => {
      if (!binary) return { bodyText: text + decoder.decode(), bodyBytes, truncated };
      const archiveBytes = archive === undefined ? new Uint8Array(0) : archive.slice(0, bodyBytes);
      return { bodyText: "", archiveBytes, bodyBytes, truncated };
    },
  };
}
export async function readBodyBounded(
  response: Response,
  maxBodyBytes: number,
  binary = false,
): Promise<BoundedBodyRead> {
  const cap = Math.max(0, Math.trunc(maxBodyBytes));
  const reader = response.body?.getReader();
  const body = bodyCollector(binary, cap);
  if (reader === undefined) return body.finish(0, false);
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const remaining = cap - bytes;
    if (chunk.value.byteLength >= remaining) {
      body.append(chunk.value.subarray(0, Math.max(0, remaining)));
      bytes += Math.min(chunk.value.byteLength, Math.max(0, remaining));
      await reader.cancel().catch(() => undefined);
      return body.finish(bytes, true);
    }
    body.append(chunk.value);
    bytes += chunk.value.byteLength;
  }
  return body.finish(bytes, false);
}
