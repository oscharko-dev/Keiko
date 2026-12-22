// A plain-data copy of an untrusted call or response, taken once before any rule reads it
// (ADR-0188 D4). Validation then reads only the copy, so an accessor, a proxy or a getter that
// answers differently on each read cannot pass a check and change afterwards. MCP input is parsed
// JSON; anything else is treated as hostile.

import { types } from "node:util";

/** Stands for a value that is not plain JSON data: every rule refuses it as the wrong type. */
export const NOT_DATA: unique symbol = Symbol("ask-human.not-data");

/** The whole value could not be read safely (a proxy or an accessor property). */
export const UNREADABLE: unique symbol = Symbol("ask-human.unreadable");

type Snapshot = unknown;

// Only a proxy can throw while its own properties are listed or described, and only an accessor
// runs code on a read; neither is plain data. Both are detected without calling anything, so no
// error is ever caught here.
function dataDescriptorValue(container: object, key: string): Snapshot {
  const descriptor = Reflect.getOwnPropertyDescriptor(container, key);
  if (descriptor === undefined) return undefined;
  return "value" in descriptor ? descriptor.value : UNREADABLE;
}

function copyArray(value: readonly unknown[], depth: number): Snapshot {
  const copy: Snapshot[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = copyValue(dataDescriptorValue(value, String(index)), depth - 1);
    if (item === UNREADABLE) return UNREADABLE;
    copy.push(item);
  }
  return copy;
}

function copyRecord(value: object, depth: number): Snapshot {
  const prototype: unknown = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return NOT_DATA;
  // A null prototype keeps a parsed "__proto__" key an ordinary own key, so it is seen as unknown.
  const copy = Object.create(null) as Record<string, Snapshot>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") continue;
    const item = copyValue(dataDescriptorValue(value, key), depth - 1);
    if (item === UNREADABLE) return UNREADABLE;
    copy[key] = item;
  }
  return copy;
}

function copyValue(value: unknown, depth: number): Snapshot {
  if (value === UNREADABLE) return UNREADABLE;
  if (typeof value === "function") return NOT_DATA;
  if (typeof value !== "object" || value === null) return value;
  if (types.isProxy(value)) return UNREADABLE;
  if (depth <= 0) return NOT_DATA;
  return Array.isArray(value) ? copyArray(value, depth) : copyRecord(value, depth);
}

/**
 * Copies plain objects (null-prototype copies), arrays and primitives up to `depth` nested
 * containers. A deeper container or a non-plain object becomes `NOT_DATA`; an accessor property or
 * a proxy anywhere in the value makes the whole value `UNREADABLE`. No getter or trap is ever
 * called.
 */
export function snapshotData(value: unknown, depth: number): Snapshot {
  return copyValue(value, depth);
}
