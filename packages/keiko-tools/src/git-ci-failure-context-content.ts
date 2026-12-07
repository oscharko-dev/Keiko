import { stripVTControlCharacters } from "node:util";
import { redact } from "@oscharko-dev/keiko-security/redaction";
import {
  appendGitCiAnnotation,
  appendGitCiCheckSummary,
  appendGitCiJob,
  type GitCiFailureTextPolicy,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import type {
  GitCiFailureCollection,
  GitCiFailureContextInput,
  GitCiFailureSource,
} from "./git-ci-failure-context-types.js";

/** Terminal sequences go first and the shared baseline redactor always runs after the caller's. */
function policy(input: GitCiFailureContextInput): GitCiFailureTextPolicy {
  return {
    stripTerminal: stripVTControlCharacters,
    redact: (text) => redact(input.redactText?.(text) ?? text),
  };
}
export function addGitCiCheckSummary(
  value: Record<string, unknown>,
  source: GitCiFailureSource,
  input: GitCiFailureContextInput,
  collection: GitCiFailureCollection,
): void {
  appendGitCiCheckSummary(value, source, policy(input), collection);
}
export function addGitCiAnnotation(
  raw: unknown,
  source: GitCiFailureSource,
  input: GitCiFailureContextInput,
  collection: GitCiFailureCollection,
): void {
  appendGitCiAnnotation(raw, source, policy(input), collection);
}
export function addGitCiJob(
  raw: Record<string, unknown>,
  source: GitCiFailureSource,
  input: GitCiFailureContextInput,
  collection: GitCiFailureCollection,
): void {
  appendGitCiJob(raw, source, policy(input), collection);
}
