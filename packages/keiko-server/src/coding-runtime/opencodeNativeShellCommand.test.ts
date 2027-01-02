import { describe, expect, it } from "vitest";

import {
  decideOpenCodeNativePolicy,
  openCodeNativeCreditedKinds,
  openCodeNativeVerificationKind,
  parseOpenCodeNativePolicyRequest,
  recordOpenCodeNativePolicyDecision,
  type OpenCodeNativePolicyDecision,
} from "./opencodeNativePolicy.js";
import { OPENCODE_NATIVE_POLICY_ACTION } from "./opencodeNativePolicyPlugin.js";

// The parts below are what the pinned runtime reports for each line: it leaves out assignments,
// declarations and the structure around a command.
function decide(line: string, parts: readonly string[]): OpenCodeNativePolicyDecision {
  const request = parseOpenCodeNativePolicyRequest({
    action: OPENCODE_NATIVE_POLICY_ACTION,
    runId: "run",
    sessionID: "ses_shell",
    permission: "shell",
    resources: parts,
    shellLines: [line],
  });
  if (request === undefined) throw new Error("native shell request refused");
  return decideOpenCodeNativePolicy({
    mode: "supervised-coding",
    workspaceRoot: process.cwd(),
    nowMs: 0,
    request,
  });
}

function shown(decision: OpenCodeNativePolicyDecision): string | undefined {
  return decision.effect === "ask" ? decision.event.nativeAction?.resources.join("\n") : undefined;
}

const LOOP = 'for i in {1..30}; do\n  printf "x %s\\n" $i > "src/daten/tabelle-$i.ts"\ndone';

describe("the command a person is asked about is the whole command", () => {
  it.each([
    [LOOP, ['printf "x %s\\n" $i > "src/daten/tabelle-$i.ts"']],
    ["export GIT_EXTERNAL_DIFF=./x.sh && git diff", ["git diff"]],
    ["PATH=./bin; ls", ["ls"]],
    ["unset PATH; ls", ["ls"]],
    ["declare -x GIT_SSH_COMMAND=./x; git status", ["git status"]],
    ["{ ls; }", ["ls"]],
    ["if true; then ls; fi", ["true", "ls"]],
    ["[[ -f a ]] && ls", ["ls"]],
    ["! ls", ["ls"]],
    ["ls\n# now remove it\nrm x", ["ls", "rm x"]],
    ['echo "a\n# b"; rm x', ['echo "a\n# b"', "rm x"]],
    ["echo a\\(#>pwned", ["echo a\\(#>pwned"]],
    ["echo \\)#>pwned", ["echo \\)#>pwned"]],
    ["echo \\<#>pwned", ["echo \\<#>pwned"]],
    ["echo a\\>#>pwned", ["echo a\\>#>pwned"]],
    ["echo \\;#>pwned", ["echo \\;#>pwned"]],
    ["echo a\\ #>pwned", ["echo a\\ #>pwned"]],
    ["echo \\&#>pwned", ["echo \\&#>pwned"]],
    ["ls \\(\\\n#>pwned", ["ls \\(\\\n#>pwned"]],
    ['echo ""#>pwned', ['echo ""#>pwned']],
    ["echo >&1touch", ["echo >&1touch"]],
    ["echo x>&1#;ls", ["echo x>&1#", "ls"]],
    ["echo '#' ; rm x", ["echo '#'", "rm x"]],
    ["echo a\\\n#b; rm x", ["echo a\\\n#b", "rm x"]],
  ])("asks about %j and shows all of it", (line, parts) => {
    expect(shown(decide(line, parts))).toBe(line);
  });

  it.each([
    ["ls", ["ls"]],
    ["ls -la && git status", ["ls -la", "git status"]],
    ["cd packages && ls", ["cd packages", "ls"]],
    ["git diff 2>/dev/null | head -20", ["git diff 2>/dev/null", "head -20"]],
    ["grep -rn whole package.json | head", ["grep -rn whole package.json", "head"]],
    ["ls\ngit log --oneline -5", ["ls", "git log --oneline -5"]],
    ["ls # list the files", ["ls"]],
    ["# look first\nls", ["ls"]],
    ["ls # it's", ["ls"]],
    ["cat package.json # $HOME (x)", ["cat package.json"]],
    ["git status # (ok)", ["git status"]],
    ["ls -la \\\n  && git status", ["ls -la", "git status"]],
    ["ls # later: npm test && git push", ["ls"]],
  ])("still runs %j without a question", (line, parts) => {
    expect(decide(line, parts).effect).toBe("allow");
  });

  it("reads a line with emoji and their selectors", () => {
    const line = 'echo "\u26a0\ufe0f check \u2705 done \u2714\ufe0f 1\ufe0f\u20e3"';
    expect(decide(line, [line]).effect).not.toBe("deny");
  });

  it("shows a long script in pieces that join to the line that runs", () => {
    const line = Array.from({ length: 200 }, (_, index) => `touch file-${String(index)}.txt`).join(
      "\n",
    );
    const decision = decide(line, ["touch file-0.txt"]);
    expect(decision.effect === "ask" && decision.event.nativeAction?.resources.length).toBe(2);
    expect(shown(decision)).toBe(line);
  });

  it.each([
    ["the line was not sent", "", ["ls"]],
    ["a reported part is not in the line", "ls", ["rm -rf x"]],
    ["one line is too long to show", `echo ${"a".repeat(2_100)}`, ["echo a"]],
    ["it holds a reordering character", "ls \u202e txt.sh", ["ls"]],
    ["it holds an escape character", "ls \u001b[2K", ["ls"]],
    ["it holds a lone carriage return", "ls # old:\rrm -rf src", ["ls"]],
    ["it holds an invisible tag character", "ls \u{e0041}", ["ls"]],
    ["it holds a selector that follows no emoji", "ls a\ufe0f", ["ls"]],
  ])("refuses a call when %s", (_label, line, parts) => {
    const decision = decide(line, parts);
    expect(decision.effect).toBe("deny");
    expect(decision.effect === "deny" && decision.message).toContain("whole command");
  });

  it("reads a part whose backquote escapes the runtime dropped", () => {
    expect(decide("echo `echo \\$HOME`", ["echo `echo \\$HOME`", "echo $HOME"]).effect).toBe("ask");
  });

  it.each([
    "npm run typecheck # && npm test",
    "npm test #&& npm run lint",
    "cd . # && npm test",
    "npm test <# && npm run lint #>",
  ])("credits no check for %j", (line) => {
    expect(openCodeNativeVerificationKind([line])).toBeUndefined();
    expect(openCodeNativeCreditedKinds([line])).toEqual([]);
  });

  it("refuses a call that carries two different lines", () => {
    const request = parseOpenCodeNativePolicyRequest({
      action: OPENCODE_NATIVE_POLICY_ACTION,
      runId: "run",
      sessionID: "ses_shell",
      permission: "shell",
      resources: ["ls"],
      shellLines: ["ls", "ls; rm x"],
    });
    expect(request?.shellLineUnread).toBe("ambiguous");
  });

  it("logs that a refused call had no readable line, without the line", () => {
    const lines: unknown[] = [];
    const request = parseOpenCodeNativePolicyRequest({
      action: OPENCODE_NATIVE_POLICY_ACTION,
      runId: "run",
      sessionID: "ses_shell",
      permission: "shell",
      resources: ["ls secret-name"],
    });
    if (request === undefined) throw new Error("native shell request refused");
    const decision = decideOpenCodeNativePolicy({
      mode: "supervised-coding",
      workspaceRoot: process.cwd(),
      nowMs: 0,
      request,
    });
    recordOpenCodeNativePolicyDecision({ write: (line) => void lines.push(line) }, "run", {
      mode: "supervised-coding",
      request,
      decision,
      outcome: "nothing-to-review",
      sessionRelation: "primary",
    });
    expect(JSON.stringify(lines)).toContain('"shellLine":"not-seen"');
    expect(JSON.stringify(lines)).not.toContain("secret-name");
  });
});
