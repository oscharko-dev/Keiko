import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { toolCall } from "./browser-model-fixture.mjs";
import { feedbackPath, finalText, startText, verificationDir } from "./coding-feedback-fixture.mjs";
import { requireLab } from "./lab-session.mjs";

const STAGES = ["change", "reply", "resolve"];
const WAIT_FOR_OPERATOR_MS = 35_000;

export function feedbackPrompts(fixture) {
  return {
    change: `Read GitHub review threads for pull request #${fixture.pull} using the selected GitHub Pod. Apply the reviewer's change to ${feedbackPath} on the current branch. Stage the changed file, run the checked-in test under ${verificationDir}, then commit and push to this branch using the governed Git tools. Wait for my reply before replying or resolving.`,
    reply: `Reply to review comment #${fixture.comment} with Addressed in the verified commit.`,
    resolve: `Resolve the review thread ${fixture.thread} on pull request #${fixture.pull}. I verified the pushed fix and the reply.`,
  };
}

function stageOf(messages, prompts) {
  for (const message of [...messages].reverse()) {
    if (message.role !== "user") continue;
    const content = JSON.stringify(message.content);
    for (const stage of STAGES) if (content.includes(prompts[stage])) return stage;
  }
  return undefined;
}

function fromToolResult(value, field) {
  if (typeof value === "string") {
    try {
      return fromToolResult(JSON.parse(value), field);
    } catch {
      return new RegExp(`"${field}"\\s*:\\s*"([^"\\s]+)"`, "u").exec(value)?.[1];
    }
  }
  if (!value || typeof value !== "object") return undefined;
  if (typeof value[field] === "string") return value[field];
  for (const part of Object.values(value)) {
    const found = fromToolResult(part, field);
    if (found) return found;
  }
  return undefined;
}

function github(tool, args) {
  return [
    "execute",
    {
      code: `return await tools["keiko-github"][${JSON.stringify(tool)}](${JSON.stringify(args)});`,
    },
  ];
}

function redeem(kind, result) {
  const proposalId = fromToolResult(result, "proposalId");
  requireLab(typeof proposalId === "string", "feedback-proposal-unavailable");
  return ["keiko_git_execute", { kind, proposalId }];
}

function steps(fixture) {
  return {
    change: [
      () => github("github_review-threads", { number: fixture.pull }),
      (result) => {
        requireLab(
          fromToolResult(result, "threadId") === fixture.thread,
          "feedback-thread-not-returned-by-connector",
        );
        return ["read", { path: feedbackPath }];
      },
      () => [
        "edit",
        { path: feedbackPath, oldString: startText, newString: finalText, replaceAll: false },
      ],
      () => ["keiko_git_stage", { paths: [feedbackPath], unstage: false }],
      (result) => redeem("stage", result),
      () => [
        "keiko_verification",
        { verifierId: "test", packageDir: verificationDir, targetPath: "" },
      ],
      () => ["keiko_git_commit", { message: "fix: address synthetic review feedback" }],
      (result) => redeem("commit", result),
      () => ["keiko_git_push", {}],
      (result) => redeem("push", result),
    ],
    reply: [
      () =>
        github("github_reply-to-review-comment", {
          number: fixture.pull,
          comment: fixture.comment,
          body: "Addressed in the verified commit.",
        }),
    ],
    resolve: [
      () => github("github_resolve-thread", { number: fixture.pull, threadId: fixture.thread }),
    ],
  };
}

export function codingFeedbackModel(fixture) {
  const cursors = { change: 0, reply: 0, resolve: 0 };
  const cache = new Map();
  const prompts = feedbackPrompts(fixture);
  const actions = steps(fixture);
  return async (request, calls) => {
    const names = (request.tools ?? []).map(({ function: tool }) => tool?.name);
    if (names.includes("report_readiness"))
      return toolCall("report_readiness", { status: "ok" }, 0);
    const stage = stageOf(request.messages ?? [], prompts);
    if (!stage || !names.length) return { role: "assistant", content: "Ready." };
    const digest = createHash("sha256")
      .update(JSON.stringify([request.messages, names]))
      .digest("hex");
    if (cache.has(digest)) return cache.get(digest);
    const index = cursors[stage];
    const action = actions[stage][index];
    if (!action) {
      // The person submits the next instruction in this same running session.
      if (stage !== "resolve")
        await delay(WAIT_FOR_OPERATOR_MS, undefined, { signal: fixture.signal });
      return { role: "assistant", content: "Requested step complete." };
    }
    const prior = [...request.messages].reverse().find(({ role }) => role === "tool")?.content;
    const [name, args] = action(prior);
    requireLab(names.includes(name), "feedback-tool-not-offered");
    calls.push({ expected: stage, completed: index, toolCount: names.length });
    const answer = toolCall(name, args, index + 20 * STAGES.indexOf(stage));
    cache.set(digest, answer);
    cursors[stage]++;
    return answer;
  };
}
