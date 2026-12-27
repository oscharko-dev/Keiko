// Every credential check of the product reads the one list of issuer-prefixed access tokens
// (packages/keiko-contracts/src/issuer-token-shapes.ts). This table proves it per consumer at the
// function its callers use, together with an ordinary look-alike that must stay allowed. The
// browser's error formatter and the ingestion label have their own tests beside them.

import { describe, expect, it } from "vitest";
import { redactLogString } from "@oscharko-dev/keiko-activity-log";
import { containsCredentialShape, redact, redactContent } from "@oscharko-dev/keiko-security";
import { isCodeTaskContentFreeNote } from "../../packages/keiko-contracts/src/code-task-acceptance.js";
import {
  hasDisallowedEvidenceContent,
  redactCodingWorkbenchEvidenceText,
} from "../../packages/keiko-contracts/src/coding-workbench-evidence.js";
import { isKnowledgePodEvidenceSafeText } from "../../packages/keiko-contracts/src/local-knowledge-pods.js";
import { looksLikeSecretShape } from "../../packages/keiko-contracts/src/memory-validation.js";
import { looksLikeBrowserSafeSourceEnvelope } from "../../packages/keiko-contracts/src/qualityIntelligence/sourceEnvelope.js";
import { asQualityIntelligenceSourceEnvelopeId } from "../../packages/keiko-contracts/src/qualityIntelligence/ids.js";
import { createStreamingRedactor } from "../../packages/keiko-security/src/redaction.js";
import { scanForSecrets } from "../../packages/keiko-memory-capture/src/secret-patterns.js";
import { containsForbiddenSecretShape } from "../../packages/keiko-server/src/qualityIntelligence/connectorErrors.js";

// Synthetic, joined at runtime: no contiguous credential shape is stored in this file.
const TOKENS: readonly (readonly [string, string])[] = [
  [
    "GitHub fine-grained",
    ["github", "pat", "Aa1Bb2Cc3Dd4Ee5Ff6Gg7H", "Ab1".repeat(19) + "Zz"].join("_"),
  ],
  ["npm", ["npm", "Ab1".repeat(12)].join("_")],
  ["GitLab", ["glpat", "Ab1-_".repeat(4)].join("-")],
  [
    "GitHub App",
    ["ghs", "1234567", `eyJ${"Ab1".repeat(20)}.eyJ${"Cd2".repeat(40)}.${"Ef3".repeat(28)}`].join(
      "_",
    ),
  ],
  ["AWS temporary", ["AS", "IA", "A2B3C4D5E6F7G2H3"].join("")],
  ["Hugging Face", ["hf", "aBcDEfgHiJkLmNOpqRsTuVwXyZabcdefgh"].join("_")],
];
// Several guards below refuse any text with `github_pat_` in it, which stays as it was: the name is
// checked for the redaction only.
const LOOK_ALIKES = [
  "npm_config_user_agent",
  "npm_getPackageVulnerabilities",
  "glpat-rotation-guide",
  ["glpat", "access-for-build-runners"].join("-"),
];
const REDACTION_LOOK_ALIKES = [...LOOK_ALIKES, "github_pat_rotation_for_service_accounts"];

function envelopeLabelIsSafe(displayLabel: string): boolean {
  return looksLikeBrowserSafeSourceEnvelope({
    kind: "repository-context",
    id: asQualityIntelligenceSourceEnvelopeId("env-repo-01"),
    displayLabel,
    provenance: {
      origin: "workspace",
      registeredAt: "2026-06-05T00:00:00Z",
      integrityHashSha256Hex: "0".repeat(64),
    },
    localRef: "scope:foo",
  });
}

const DETECTORS: readonly (readonly [string, (value: string) => boolean])[] = [
  ["credential detector", containsCredentialShape],
  ["Activity Log value", (value): boolean => redactLogString(value) !== value],
  ["memory audit summary", looksLikeSecretShape],
  ["memory capture", (value): boolean => scanForSecrets(value) !== null],
  ["Workbench evidence", hasDisallowedEvidenceContent],
  ["code task note", (value): boolean => !isCodeTaskContentFreeNote(value)],
  ["Knowledge Pod evidence", (value): boolean => !isKnowledgePodEvidenceSafeText(value)],
  ["source envelope label", (value): boolean => !envelopeLabelIsSafe(value)],
  ["connector payload", containsForbiddenSecretShape],
];

describe.each(DETECTORS)("%s", (_consumer, refuses) => {
  it.each(TOKENS)("refuses a %s token", (_name, token) => {
    expect(refuses(token)).toBe(true);
  });

  it.each(LOOK_ALIKES)("allows the ordinary name %s", (name) => {
    expect(refuses(name)).toBe(false);
  });
});

describe("redaction", () => {
  const projections: readonly (readonly [string, (text: string) => string])[] = [
    ["strict", (text): string => redact(text)],
    ["content floor", (text): string => redactContent(text, "preserve")],
    ["strict content", (text): string => redactContent(text, "redact")],
  ];

  it.each(projections)(
    "%s removes every token from prose, configuration and code",
    (_name, run) => {
      for (const [, token] of TOKENS) {
        for (const text of [
          `The value ${token} was pasted.`,
          `//registry.example.test/:_authToken=${token}\n`,
          `const value = "${token}";\n`,
          JSON.stringify({ output: `first line\n${token}` }),
        ]) {
          expect(run(text)).not.toContain(token);
        }
      }
    },
  );

  it.each(projections)("%s keeps ordinary look-alikes", (_name, run) => {
    for (const name of REDACTION_LOOK_ALIKES)
      expect(run(`Read ${name} first.`)).toBe(`Read ${name} first.`);
  });

  it("removes a token that arrives in pieces", () => {
    for (const [, token] of TOKENS) {
      const stream = createStreamingRedactor((text) => redactContent(text, "preserve"));
      const pieces = Array.from(`Take ${token} now\nand go on\n`, (char) => stream.push(char));
      expect(pieces.join("") + stream.finish()).toBe("Take [REDACTED] now\nand go on\n");
    }
  });

  it("names a removed token as a credential in the evidence summary", () => {
    for (const [, token] of TOKENS) {
      expect(redactCodingWorkbenchEvidenceText(token)).toContain("redacted-credential");
    }
  });
});
