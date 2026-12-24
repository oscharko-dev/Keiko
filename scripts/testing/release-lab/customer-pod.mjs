import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URLSearchParams } from "node:url";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import { activateCustomerModel, pairCustomerProduct, until } from "./customer-workbench.mjs";

const TURNS = 120;
const PODS = "/api/local-knowledge/capsules";

async function expectResponse(session, method, path, body, status) {
  const result = await session.request(method, path, body);
  if (result.status !== status) {
    throw new Error(
      `the installed Pod fixture could not complete ${method} (HTTP ${result.status})`,
    );
  }
  return result.json;
}

async function indexPod(session, repository) {
  const rootPath = join(repository, "reference");
  mkdirSync(rootPath);
  writeFileSync(
    join(rootPath, "catalogue.md"),
    "# Synthetic catalogue\nThe laboratory sample is named Cobalt.\n",
  );
  const { capsule } = await expectResponse(
    session,
    "POST",
    PODS,
    { displayName: "Synthetic catalogue" },
    201,
  );
  const pod = `${PODS}/${encodeURIComponent(capsule.id)}`;
  await expectResponse(
    session,
    "POST",
    `${pod}/connection`,
    {
      scope: { kind: "folder", rootPath: realpathSync(rootPath), recursive: true },
      displayName: "Synthetic reference",
    },
    201,
  );
  const accepted = await expectResponse(session, "POST", `${pod}/index`, { confirm: true }, 202);
  await until(
    async () => {
      const { indexingJobs } = await expectResponse(session, "GET", pod, undefined, 200);
      const job = indexingJobs.find(
        ({ id }) => accepted.jobId === undefined || id === accepted.jobId,
      );
      if (job?.status === "failed" || job?.status === "cancelled")
        throw new Error("synthetic Pod indexing failed");
      return job?.status === "succeeded";
    },
    120_000,
    "synthetic Pod indexing did not finish",
  );
  return capsule.id;
}

async function bindPod(session, projectPath, capsuleId) {
  const { chat } = await expectResponse(
    session,
    "POST",
    "/api/chats",
    {
      projectPath,
      title: "Synthetic Pod qualification",
      selectedModel: CUSTOMER_SHAPE_MODEL,
    },
    201,
  );
  const path = `/api/chats?id=${encodeURIComponent(chat.id)}`;
  const bound = await expectResponse(
    session,
    "PATCH",
    path,
    {
      localKnowledgeScopes: [{ kind: "capsule", capsuleId, connectedAtMs: Date.now() }],
    },
    200,
  );
  if (
    typeof bound.chat?.groundingScopeIdentity !== "string" ||
    bound.chat.localKnowledgeScopes?.[0]?.capsuleId !== capsuleId
  ) {
    throw new Error("the installed Chat did not acknowledge the Pod binding");
  }
  return { chatId: chat.id, scope: bound.chat.groundingScopeIdentity };
}

function askPod(session, projectPath, chat, turn) {
  return session.request("POST", "/api/chats/messages/grounded", {
    projectPath,
    chatId: chat.chatId,
    modelId: CUSTOMER_SHAPE_MODEL,
    expectedGroundingScopeIdentity: chat.scope,
    clientTurnId: randomUUID(),
    content: `Question ${turn}. What is the sample name in the connected catalogue?`,
  });
}

async function assertPersistedAnswers(session, projectPath, chat, answers) {
  const params = new URLSearchParams({ chatId: chat.chatId, projectPath, limit: "500" });
  const result = await expectResponse(
    session,
    "GET",
    `/api/chats/messages?${params}`,
    undefined,
    200,
  );
  const stored = new Set(
    result.messages.filter(({ role }) => role === "assistant").map(({ id }) => id),
  );
  if (stored.size !== answers.size || [...answers].some((id) => !stored.has(id))) {
    throw new Error("the installed Chat did not persist every distinct Pod answer");
  }
}

function assertRegistrations(context, expected) {
  const registration = activityLogLines(context.stateDir).filter(
    (line) =>
      line.op === "chat.tool-authority.operation" &&
      (line.phase ?? line.extra?.phase) === "register",
  );
  for (const [outcome, count] of Object.entries(expected)) {
    if (
      registration.filter((line) => (line.outcome ?? line.extra?.outcome) === outcome).length !==
      count
    ) {
      throw new Error("the installed Pod turns lack the expected chat authority registrations");
    }
  }
}

export async function qualifyPodTurns(context) {
  const session = await pairCustomerProduct(context);
  await activateCustomerModel(session);
  const { project } = await expectResponse(
    session,
    "POST",
    "/api/projects",
    {
      path: context.repository,
      name: "Synthetic Pod project",
    },
    201,
  );
  const capsuleId = await indexPod(session, context.repository);
  const chat = await bindPod(session, project.path, capsuleId);
  return runPodSession(context, session, project.path, chat);
}

async function runPodSession(context, session, projectPath, chat) {
  const answers = new Set();
  for (let turn = 1; turn <= TURNS; turn += 1) {
    const result = await askPod(session, projectPath, chat, turn);
    if (turn === 65 && result.status === 403 && result.json.error?.code === "FORBIDDEN") {
      await assertPersistedAnswers(session, projectPath, chat, answers);
      context.stop();
      assertRegistrations(context, { allowed: 64, invalid: 1 });
      return "authority-limit";
    }
    recordPodAnswer(result, answers, turn);
  }
  await assertPersistedAnswers(session, projectPath, chat, answers);
  context.stop();
  assertRegistrations(context, { allowed: TURNS, invalid: 0 });
  return "120-turns-completed";
}

// A Pod answer carries no evidence run of its own; `noEvidence` says whether the Pod was read.
export function recordPodAnswer(result, answers, turn) {
  const answerId = result.json.assistantMessageId;
  if (
    result.status !== 200 ||
    typeof answerId !== "string" ||
    answers.has(answerId) ||
    !result.json.content?.includes("Cobalt") ||
    result.json.noEvidence !== false
  ) {
    throw new Error(
      `the installed Pod did not complete distinct grounded turn ${turn} (HTTP ${result.status})`,
    );
  }
  answers.add(answerId);
}
