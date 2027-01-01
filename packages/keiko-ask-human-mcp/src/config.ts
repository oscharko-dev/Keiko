import { isAbsolute, normalize } from "node:path";
import { ASK_HUMAN_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { InputError, ownerPrivateState } from "@oscharko-dev/keiko-security/owner-private-state";

export const privateState = ownerPrivateState("Ask Human server");

type Channel = "elicitation" | "browser" | "terminal";
const CHANNELS: readonly Channel[] = ["browser", "terminal", "elicitation"];
const CONFIGURATION_FIELDS = new Set([
  "stateDir",
  "transport",
  "port",
  "requestsPerRun",
  "channelOrder",
]);

export interface Configuration {
  readonly stateDir: string;
  readonly transport: "stdio" | "http";
  readonly port: number;
  readonly requestsPerRun: number;
  readonly preferForm: boolean;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new InputError("Provide an Ask Human configuration object.");
  return Object.fromEntries(Object.entries(value));
}

function integer(value: unknown, min: number, max: number, guidance: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new InputError(guidance);
  return value;
}

function prefersForm(value: unknown): boolean {
  if (value === undefined) return false;
  if (!Array.isArray(value) || value.length !== CHANNELS.length)
    throw new InputError("List elicitation, browser and terminal once each in channelOrder.");
  if (!CHANNELS.every((channel) => value.includes(channel)))
    throw new InputError("List elicitation, browser and terminal once each in channelOrder.");
  return value[0] === "elicitation";
}

export function parseConfiguration(raw: unknown): Configuration {
  const values = object(raw);
  if (Object.keys(values).some((key) => !CONFIGURATION_FIELDS.has(key)))
    throw new InputError("The Ask Human configuration contains an unknown setting.");
  const {
    stateDir,
    transport = "stdio",
    port = 0,
    requestsPerRun = ASK_HUMAN_LIMITS.defaultRequestsPerRun,
    channelOrder,
  } = values;
  if (typeof stateDir !== "string" || !isAbsolute(stateDir))
    throw new InputError("Choose an absolute, owner-private Ask Human stateDir.");
  if (transport !== "stdio" && transport !== "http")
    throw new InputError("Choose stdio or http for the Ask Human transport.");

  const defaultBudget = ASK_HUMAN_LIMITS.defaultRequestsPerRun;
  return {
    stateDir: normalize(stateDir),
    transport,
    port: integer(port, 0, 65_535, "Choose an Ask Human port from 0 to 65535."),
    requestsPerRun: integer(
      requestsPerRun,
      defaultBudget,
      Number.MAX_SAFE_INTEGER,
      "The Ask Human request limit starts at 20 and can be raised.",
    ),
    preferForm: prefersForm(channelOrder),
  };
}

export function loadConfiguration(args: readonly string[]): Configuration {
  return privateState.loadConfiguration(args, parseConfiguration);
}
