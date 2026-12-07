import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import { HELP_CONTENT, HELP_TOPICS, helpTopicForWindow, isHelpTopic } from "./helpTopics";

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../public");

// A PNG stores its pixel size in the IHDR chunk: width at byte 16, height at byte 20.
function pngSize(bytes: Buffer): { readonly width: number; readonly height: number } {
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("help topics", () => {
  it("names only real window types and gives each one a guide", () => {
    for (const topic of HELP_TOPICS) {
      expect(WIN_TYPES[topic]).toBeDefined();
      expect(HELP_CONTENT[topic].steps.length).toBeGreaterThan(0);
      expect(helpTopicForWindow(topic)).toBe(topic);
    }
  });

  it("has no guide for the Help window itself or other windows", () => {
    expect(helpTopicForWindow("help")).toBeNull();
    expect(helpTopicForWindow("settings")).toBeNull();
  });

  it.each([undefined, null, "", "Chat", "chat ", "../files", 1, {}])(
    "rejects %s as a topic",
    (value) => {
      expect(isHelpTopic(value)).toBe(false);
    },
  );

  it("ships every screenshot at the size the guide reserves for it", () => {
    const figures = HELP_TOPICS.flatMap((topic) =>
      HELP_CONTENT[topic].steps.flatMap((step) => (step.figure === undefined ? [] : [step.figure])),
    );
    expect(figures.length).toBeGreaterThan(0);
    for (const figure of figures) {
      expect(figure.src).toMatch(/^\/help\/[a-zA-Z]+\.png$/);
      const bytes = readFileSync(`${PUBLIC_DIR}${figure.src}`);
      expect(pngSize(bytes)).toEqual({ width: figure.width, height: figure.height });
    }
  });
});
