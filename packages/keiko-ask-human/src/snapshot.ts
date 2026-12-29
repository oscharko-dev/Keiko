// A plain-data copy of an untrusted call or response, taken once before any rule reads it
// (ADR-0188 D4). Validation then reads only the copy, so an accessor, a proxy or a getter that
// answers differently on each read cannot pass a check and change afterwards. MCP input is parsed
// JSON; anything else is treated as hostile.

import { types } from "node:util";

/** Stands for a value that is not plain JSON data: every rule refuses it as the wrong type. */
export const NOT_DATA: unique symbol = Symbol("ask-human.not-data");

/** The whole value could not be read safely (a proxy or an accessor property). */
export const UNREADABLE: unique symbol = Symbol("ask-human.unreadable");

/** An array exceeded the caller's item bound before any element was inspected. */
export const TOO_MANY_ITEMS: unique symbol = Symbol("ask-human.too-many-items");

// Only a proxy can throw while its own properties are listed or described, and only an accessor
// runs code on a read; neither is plain data. Both are detected without calling anything, so no
// error is ever caught here.
function dataDescriptorValue(container: object, key: string): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(container, key);
  if (descriptor === undefined) return undefined;
  return "value" in descriptor ? descriptor.value : UNREADABLE;
}

function copyArray(value: readonly unknown[], depth: number, maxItems: number): unknown {
  if (value.length > maxItems) return TOO_MANY_ITEMS;
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = copyValue(dataDescriptorValue(value, String(index)), depth - 1, maxItems);
    if (item === UNREADABLE) return UNREADABLE;
    copy.push(item);
  }
  return copy;
}

function copyRecord(value: object, depth: number, maxItems: number): unknown {
  const prototype: unknown = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return NOT_DATA;
  // A null prototype keeps a parsed "__proto__" key an ordinary own key, so it is seen as unknown.
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") continue;
    const item = copyValue(dataDescriptorValue(value, key), depth - 1, maxItems);
    if (item === UNREADABLE) return UNREADABLE;
    copy[key] = item;
  }
  return copy;
}

function copyValue(value: unknown, depth: number, maxItems: number): unknown {
  if (value === UNREADABLE) return UNREADABLE;
  if (typeof value === "function") return NOT_DATA;
  if (typeof value !== "object" || value === null) return value;
  if (types.isProxy(value)) return UNREADABLE;
  if (depth <= 0) return NOT_DATA;
  return Array.isArray(value)
    ? copyArray(value, depth, maxItems)
    : copyRecord(value, depth, maxItems);
}

/**
 * Copies plain objects (null-prototype copies), arrays and primitives up to `depth` nested
 * containers. A deeper container or a non-plain object becomes `NOT_DATA`. An encountered accessor
 * property or proxy makes the whole value `UNREADABLE`. No getter or trap is ever
 * called. Arrays over `maxItems` become `TOO_MANY_ITEMS` without reading their elements.
 */
export function snapshotData(value: unknown, depth: number, maxItems = 0): unknown {
  return copyValue(value, depth, maxItems);
}
