import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { catalogJsonBytes } from "@oscharko-dev/keiko-tool-catalog";
import { GITHUB_READ_INCOMPLETE_RULE } from "./refusals.js";

interface Fitted {
  readonly items: readonly CatalogJsonObject[];
  /** Long text of at least one row was left out. */
  readonly cut: boolean;
  /** Whole rows did not fit. */
  readonly dropped: boolean;
}

// A row that does not fit keeps what identifies it: its long text is left out, the row stays.
// A page that lost whole rows would skip them for good, because the next page starts after them.
function withoutLongText(item: CatalogJsonObject): CatalogJsonObject {
  const { patch, text, ...identity } = item;
  if (patch === undefined && text === undefined) return item;
  return {
    ...identity,
    trimmed: true,
    ...(item.patchState === undefined ? {} : { patchState: "left-out" }),
  };
}

// The smallest form a row may take: without its long text, but only where that saves bytes. A
// row whose text is shorter than the mark that replaces it stays as it is.
function smallest(item: CatalogJsonObject): {
  readonly row: CatalogJsonObject;
  readonly bytes: number;
} {
  const lean = withoutLongText(item);
  const leanBytes = catalogJsonBytes(lean);
  const full = catalogJsonBytes(item);
  return leanBytes < full ? { row: lean, bytes: leanBytes } : { row: item, bytes: full };
}

function fitItems(
  base: CatalogJsonObject,
  items: readonly CatalogJsonObject[],
  maxBytes: number,
): Fitted {
  // The smallest form of every row is reserved first; long text takes what is left, in order.
  const least = items.map((item) => smallest(item));
  // What the rows after the current one need at least: each its smallest form and the comma
  // before it. The first row of the list has no comma before it.
  let reserved = least.reduce((sum, { bytes: size }) => sum + size + 1, 0);
  let bytes = catalogJsonBytes({ ...base, items: [] });
  const fitted: CatalogJsonObject[] = [];
  // A ceiling below the result's own frame holds nothing, not even an empty list.
  if (bytes > maxBytes) return { items: fitted, cut: true, dropped: true };
  let cut = false;
  for (const [index, item] of items.entries()) {
    const own = least[index] ?? { row: item, bytes: catalogJsonBytes(item) };
    reserved -= own.bytes + 1;
    const comma = index === 0 ? 0 : 1;
    const full = catalogJsonBytes(item);
    const whole = bytes + comma + full + reserved <= maxBytes;
    const size = comma + (whole ? full : own.bytes);
    if (bytes + size > maxBytes) return { items: fitted, cut: true, dropped: true };
    cut ||= !whole && own.row !== item;
    bytes += size;
    fitted.push(whole ? item : own.row);
  }
  return { items: fitted, cut, dropped: false };
}

/**
 * The result with as many of its rows as its byte ceiling holds. Every row keeps what identifies
 * it; long text is left out where it does not fit, and the result then says that it is
 * incomplete. Nothing is returned when even the rows without their long text do not fit: a page
 * cut by whole rows would let the next page skip them.
 */
export function fitGitHubResult(
  data: CatalogJsonObject,
  items: readonly CatalogJsonObject[],
  maxBytes: number,
): CatalogJsonObject | undefined {
  const incomplete = { ...data, truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE };
  if (data.truncated !== true) {
    // A complete result is measured as it is sent, before any trimming is considered: the rule
    // of an incomplete result costs it nothing.
    const whole = { ...data, items: [...items] };
    if (catalogJsonBytes(whole) <= maxBytes) return whole;
  }
  // Measured with the rule an incomplete result carries, so a cut made here still fits.
  const fitted = fitItems(incomplete, items, maxBytes);
  return fitted.dropped ? undefined : { ...incomplete, items: fitted.items };
}
