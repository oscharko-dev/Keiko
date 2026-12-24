import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { flatten } from "../../coding-workbench-lab/activity-log-events.mjs";

// A control must fail on its own invariant. Parse errors and missing files cannot prove it.
class MissingProof extends Error {}

export function requireProof(condition, reason) {
  if (!condition) throw new MissingProof(reason);
}

export function control(reason, exercise) {
  try {
    exercise();
  } catch (error) {
    if (error instanceof MissingProof && error.message === reason) return;
    throw error;
  }
  throw new MissingProof("adverse control accepted");
}

export function single(values, reason) {
  requireProof(values.length === 1, reason);
  return values[0];
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function directory(root, name) {
  const path = join(root, name);
  requireProof(lstatSync(path).isDirectory(), "capture directory");
  return realpathSync(path);
}

export function raw(root, name, allowEmpty = false) {
  const path = join(root, name);
  requireProof(lstatSync(path).isFile(), "capture file");
  const content = readFileSync(path, "utf8");
  requireProof(allowEmpty || content.trim() !== "", "empty capture");
  return content;
}

export function json(root, name) {
  return JSON.parse(raw(root, name));
}

export function activity(root) {
  return raw(root, "activity.jsonl")
    .trimEnd()
    .split(/\r?\n/u)
    .map((text) => {
      const event = JSON.parse(text);
      const line = flatten(event);
      requireProof(typeof line.op === "string" && line.op === event.op, "activity operation");
      requireProof(Number.isFinite(Date.parse(line.ts)), "activity timestamp");
      requireProof(line.correlationId === event.correlationId, "activity identity");
      return line;
    });
}

export function history(root, runId, name = "history.json") {
  const { task, messages, truncated } = json(root, name);
  requireProof(truncated === false && task.latestRunId === runId, "history run");
  requireProof(messages.length >= 2 && messages.at(-1).role === "assistant", "history answer");
  const answer = messages.at(-1).content;
  requireProof(typeof answer === "string" && answer.trim() !== "", "empty assistant text");
  return { task, messages, answer: answer.trim() };
}

function words(text) {
  return text.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function pattern(text) {
  return words(text)
    .map((word) => word + " ")
    .join("");
}

function closesFence(fence, line) {
  const marker = /^[\s>]*(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
  return marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length;
}

// Splits a Markdown answer into its prose and its fenced code blocks.
function answerBlocks(source) {
  const blocks = [{ lines: [] }];
  let fence;
  for (const line of source.split(/\r?\n/u)) {
    const opened = fence ? undefined : /^[\s>]*(`{3,}|~{3,})\s*([^\s`]*)/u.exec(line);
    if (opened) {
      fence = opened[1];
      blocks.push({ label: opened[2] || "text", lines: [] });
    } else if (fence && closesFence(fence, line)) {
      fence = undefined;
      blocks.push({ lines: [] });
    } else blocks.at(-1).lines.push(line);
  }
  return blocks;
}

// The page draws the number of a list item outside the text. It shows only web links as links.
function proseLine(line) {
  const [, item, rest] = /^[\s>]*(\d+)[.)]\s(.*)$/u.exec(line) ?? [undefined, undefined, line];
  const text = pattern(rest.replace(/\]\(https?:[^)\s]*(?:\s+"[^"]*")?\)/gu, "] "));
  return item === undefined ? text : `(?:${item} )?${text}`;
}

// A code block shows its language in lower case, a copy button and the number of every line.
function renderedBlock({ label, lines }) {
  if (label === undefined) return lines.map(proseLine).join("");
  const code = lines.length === 0 ? [""] : lines;
  return (
    pattern(label.toLowerCase()) +
    "Copy " +
    code.map((line, index) => `${String(index + 1)} ${pattern(line)}`).join("")
  );
}

/**
 * True when the visible text shows every word of the Markdown answer in one piece, and with `only`
 * nothing else. Punctuation is not compared, because Markdown and layout both use it. Diagrams,
 * formulas and diffs have views of their own and are not recognized.
 */
export function rendersAnswer(visible, source, only = false) {
  const expected = answerBlocks(source).map(renderedBlock).join("");
  const shown = pattern(visible.replaceAll("(opens in new tab)", " "));
  const whole = only ? `^${expected}$` : `(?:^| )${expected}`;
  return words(source).length > 0 && new RegExp(whole, "u").test(shown);
}

export function finalState(log) {
  const matches = [...log.matchAll(/^\d\d:\d\d:\d\d final (\{.*\})\r?$/gmu)];
  return JSON.parse(single(matches, "final")[1]).state;
}
