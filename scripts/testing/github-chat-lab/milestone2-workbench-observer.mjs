import { URL } from "node:url";
import { walkLog } from "./release2-walk-support.mjs";

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const KNOWN_TOOL =
  /^(?:keiko[-_]github[-_])?(?:github[._-])?(?:stage[-_]review|submit[-_]review|review[-_]summary|pull[-_]request)$/u;
const MESSAGE_PATH = /\/api\/session\/[^/]+\/message/u;
const CONTAINER_KEYS = ["data", "messages", "items", "parts", "body"];
const SHAPE_LIMIT = 25;

/** The closed shape of one tool part: its size and character classes, never an unknown name. */
export function toolShape(part) {
  const { name } = part;
  return {
    phase: "workbench-tool-shape",
    valid: TOOL_NAME.test(name),
    size: name.length,
    kind: KNOWN_TOOL.test(name) ? name : undefined,
    firstAscii: /^[A-Za-z]/u.test(name),
    hasWhitespace: /\s/u.test(name),
    hasNonName: /[^A-Za-z0-9_.-]/u.test(name),
    pending: part.state?.status === "pending",
  };
}

function noteToolPart(part, seen) {
  const detail = toolShape(part);
  const signature = JSON.stringify(detail);
  if (seen.has(signature) || seen.size >= SHAPE_LIMIT) return;
  seen.add(signature);
  walkLog(detail);
}

function observeToolParts(value, seen) {
  if (Array.isArray(value)) {
    for (const item of value) observeToolParts(item, seen);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (value.type === "tool" && typeof value.name === "string") noteToolPart(value, seen);
  for (const key of CONTAINER_KEYS)
    if (Object.hasOwn(value, key)) observeToolParts(value[key], seen);
}

/**
 * Logs the closed shape of every tool part the product streams to the browser, once per distinct
 * shape. Returns the function that restores the original fetch.
 */
export function observeToolShapes() {
  const original = globalThis.fetch;
  const seen = new Set();
  globalThis.fetch = async (input, init) => {
    const response = await original(input, init);
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname === "127.0.0.1" && MESSAGE_PATH.test(url.pathname) && response.ok) {
      void response
        .clone()
        .json()
        .then(
          (body) => observeToolParts(body, seen),
          () => undefined,
        );
    }
    return response;
  };
  return () => {
    globalThis.fetch = original;
  };
}
