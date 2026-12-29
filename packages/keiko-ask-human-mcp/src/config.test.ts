import { resolve } from "node:path";
import { ASK_HUMAN_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { expect, it } from "vitest";
import { parseConfiguration } from "./config.js";

const stateDir = resolve("ask-human-configuration-fixture");

it("defaults to stdio and opts into trusted elicitation only when selected first", () => {
  const defaults = {
    stateDir,
    transport: "stdio",
    port: 0,
    requestsPerRun: ASK_HUMAN_LIMITS.defaultRequestsPerRun,
    preferForm: false,
  };
  expect(parseConfiguration({ stateDir })).toEqual(defaults);
  expect(
    parseConfiguration({ stateDir, channelOrder: ["terminal", "elicitation", "browser"] }),
  ).toEqual(defaults);
  expect(
    parseConfiguration({
      stateDir,
      transport: "http",
      channelOrder: ["elicitation", "browser", "terminal"],
    }),
  ).toEqual({ ...defaults, transport: "http", preferForm: true });
});

it.each([
  { fields: undefined, message: "configuration object" },
  { fields: [], message: "configuration object" },
  { fields: { stateDir: "relative/path" }, message: "absolute" },
  { fields: { stateDir, transport: "network" }, message: "stdio or http" },
  { fields: { stateDir, port: -1 }, message: "port" },
  { fields: { stateDir, port: "0" }, message: "port" },
  {
    fields: { stateDir, requestsPerRun: ASK_HUMAN_LIMITS.defaultRequestsPerRun - 1 },
    message: "request limit",
  },
  { fields: { stateDir, channelOrder: "elicitation" }, message: "once each" },
  { fields: { stateDir, channelOrder: ["elicitation", "browser"] }, message: "once each" },
  {
    fields: { stateDir, channelOrder: ["elicitation", "browser", "browser"] },
    message: "once each",
  },
  { fields: { stateDir, unknown: true }, message: "unknown setting" },
])("refuses a configuration with $message", ({ fields, message }) => {
  expect(() => parseConfiguration(fields)).toThrow(message);
});
