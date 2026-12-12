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

export interface TailBodyRead {
  /** The last `keepBytes` of what was read, or less when the body was shorter. */
  readonly tail: Uint8Array;
  readonly bodyBytes: number;
  /** Bytes before the tail were dropped. */
  readonly headDropped: boolean;
  /** The body passed `limitBytes`; reading stopped there and the tail is not the body's end. */
  readonly overLimit: boolean;
}

function lastBytes(kept: Uint8Array, chunk: Uint8Array, keepBytes: number): Uint8Array {
  if (chunk.byteLength >= keepBytes) return chunk.slice(chunk.byteLength - keepBytes);
  const total = Math.min(keepBytes, kept.byteLength + chunk.byteLength);
  const next = new Uint8Array(total);
  const fromKept = total - chunk.byteLength;
  next.set(kept.subarray(kept.byteLength - fromKept), 0);
  next.set(chunk, fromKept);
  return next;
}

/**
 * Reads a body to its end and keeps only its last `keepBytes`, the part of a log where a failure is
 * reported. Reading stops past `limitBytes`, so a body of any size costs bounded time and memory.
 */
export async function readBodyTail(
  response: Response,
  limitBytes: number,
  keepBytes: number,
): Promise<TailBodyRead> {
  const reader = response.body?.getReader();
  let kept: Uint8Array = new Uint8Array(0);
  let bytes = 0;
  if (reader === undefined)
    return { tail: kept, bodyBytes: 0, headDropped: false, overLimit: false };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > limitBytes) {
      await reader.cancel().catch(() => undefined);
      return { tail: kept, bodyBytes: bytes, headDropped: true, overLimit: true };
    }
    kept = lastBytes(kept, chunk.value, keepBytes);
  }
  return { tail: kept, bodyBytes: bytes, headDropped: bytes > kept.byteLength, overLimit: false };
}
