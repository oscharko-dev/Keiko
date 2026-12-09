import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

/**
 * Pure comparisons of the Release 3 gap walks: a card against GitHub's own rows. Nothing here
 * reads the network, and nothing keeps a body: only counts and an equality verdict leave it.
 */

const DIGEST = /^[a-z0-9]{3,16}:[0-9a-f]{16,128}$/u;

/** The text's SHA-256, so a body is compared and never stored. */
export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The card's rows against GitHub's asset list, position by position: ID, name, size, and the
 * content digest when GitHub states one in the shape the product shows.
 */
export function assetRowsMatch(items, native) {
  if (!Array.isArray(items) || !Array.isArray(native) || items.length !== native.length)
    return false;
  return native.every((row, index) => {
    const item = items[index];
    const digest =
      typeof row.digest === "string" && DIGEST.test(row.digest) ? row.digest : undefined;
    return (
      item?.id === String(row.id) &&
      item.name === row.name &&
      item.byteCount === row.size &&
      item.digest === digest
    );
  });
}

/** Whether every uploaded asset is listed, in the stored state, with exactly the uploaded size. */
export function uploadsListed(native, uploads) {
  return (
    Array.isArray(native) &&
    native.length === uploads.length &&
    uploads.every((upload) =>
      native.some(
        (row) =>
          row.name === upload.name &&
          row.state === "uploaded" &&
          row.size === Buffer.byteLength(upload.text),
      ),
    )
  );
}

/**
 * The generated notes against GitHub's own generation for the same tags: the same name, and the
 * same body by SHA-256. A card that cut the text is not the notes GitHub generated.
 */
export function notesMatch(result, native) {
  const [item] = result?.items ?? [];
  const text = result?.truncated === true ? undefined : item?.text;
  if (typeof text !== "string" || !sameNotes(item, native)) return false;
  return {
    passed: true,
    extra: { notesByteCount: Buffer.byteLength(text), notesDigestEqual: true },
  };
}

function sameNotes(item, native) {
  return (
    typeof native?.body === "string" &&
    item.title === native.name &&
    sha256(item.text) === sha256(native.body)
  );
}

/** The run's attempt and head against the attempt read before: unchanged, or exactly one further. */
export function attemptState(run, before) {
  if (run?.head_sha !== before.head || !Number.isSafeInteger(run.run_attempt)) return "invalid";
  if (run.run_attempt === before.attempt) return "unchanged";
  return run.run_attempt === before.attempt + 1 ? "advanced" : "invalid";
}
