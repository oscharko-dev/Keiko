import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import {
  planJiraPullLink,
  jiraPullLinkCallAllowed,
} from "../../../packages/keiko-server/dist/github/jiraPullLink.js";
import {
  checked,
  basicAuth,
  loadSession,
  assertSessionServerInfo,
  requireLicense,
  labSessionConnection,
  readPrivateFile,
} from "../jira-chat-lab/lab-client.mjs";
import { createPod } from "../jira-chat-lab/browser-read.mjs";
import { connectPodFromPanel } from "../jira-chat-lab/browser-connections.mjs";
import {
  approveWorkflowExchange,
  enterComposerText,
  focusWorkflowChat,
  isChatSendRequest,
} from "../jira-chat-lab/browser-workflow-turn.mjs";
import { chatMessages } from "./reads-browser.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { requireLab } from "./lab-session.mjs";
import { mergeLinkFixture } from "./merge-link-fixtures.mjs";
import { decideGitHubLabWrite, withGitHubLabBrowser } from "./everyday-browser-context.mjs";

async function issueFixture(jira, target) {
  const request = (name, method, path, body) =>
    checked(jira, name, method, path, basicAuth(jira, "api"), body);
  const marker = createHash("sha256").update(target.base).digest("hex").slice(0, 20);
  const summary = `Synthetic connector reciprocal link ${marker}`;
  const result = await request("link-fixture-search", "POST", "/rest/api/2/search", {
    jql: `project = KEIKO AND summary ~ "${marker}"`,
    fields: ["summary"],
    maxResults: 2,
  });
  requireLab(
    result.total <= 1 && result.issues.length === result.total,
    "jira-link-fixture-ambiguous",
  );
  if (result.total === 1) {
    requireLab(result.issues[0].fields.summary === summary, "jira-link-fixture-mismatch");
    return result.issues[0].key;
  }
  const project = await request("link-fixture-project", "GET", "/rest/api/2/project/KEIKO");
  const type = project.issueTypes.find((row) => row.subtask === false && /^\d+$/u.test(row.id));
  requireLab(project.key === "KEIKO" && type !== undefined, "jira-link-fixture-type-unavailable");
  const fields = { project: { key: "KEIKO" }, issuetype: { id: type.id }, summary };
  const meta = await request(
    "link-fixture-fields",
    "GET",
    `/rest/api/2/issue/createmeta/KEIKO/issuetypes/${type.id}?maxResults=100`,
  );
  requireLab(meta.isLast === true, "jira-link-fixture-fields-incomplete");
  for (const field of meta.values) {
    if (!field.required || field.hasDefaultValue || Object.hasOwn(fields, field.fieldId)) continue;
    requireLab(
      /^customfield_\d+$/u.test(field.fieldId) && field.schema?.type === "string",
      "jira-link-fixture-field-unavailable",
    );
    fields[field.fieldId] = summary;
  }
  const created = await request("link-fixture-create", "POST", "/rest/api/2/issue", {
    fields,
  });
  requireLab(/^KEIKO-[1-9]\d*$/u.test(created.key), "jira-link-fixture-invalid");
  return created.key;
}

async function jiraObservation(jira, plan) {
  const route = `/rest/api/2/issue/${plan.issueKey}/remotelink`;
  const auth = basicAuth(jira, "api");
  const links = await checked(jira, "link-list-readback", "GET", route, auth);
  const found = links.filter((row) => row.globalId === plan.value.globalId);
  requireLab(found.length <= 1, "jira-link-ambiguous");
  if (!found.length) return false;
  const item = await checked(
    jira,
    "single-link-readback",
    "GET",
    route + "/" + String(found[0].id),
    auth,
  );
  requireLab(
    item.globalId === plan.value.globalId &&
      item.object.url === plan.value.url &&
      item.object.title === plan.value.title,
    "jira-link-readback-mismatch",
  );
  return true;
}

async function pullObservation(api, plan, target) {
  // This fresh, run-owned PR starts empty, so a second page would not belong to this proof.
  const path = `${target.root}/issues/${String(target.number)}/comments?per_page=100`;
  const response = await api(path);
  const rows = expectGitHub(response, 200, "pull-comments-readback-unavailable");
  requireLab(!response.headers.get("link")?.includes('rel="next"'), "pull-comments-incomplete");
  const comments = rows.filter((row) => row.body === plan.issueUrl);
  requireLab(comments.length <= 1, "pull-link-ambiguous");
  if (!comments.length) return false;
  const observed = expectGitHub(
    await api(`${target.root}/issues/comments/${String(comments[0].id)}`),
    200,
    "pull-link-detail-unavailable",
  );
  requireLab(
    observed.id === comments[0].id && observed.body === plan.issueUrl,
    "pull-link-readback-mismatch",
  );
  return true;
}

async function decide(run, exchange, facts, seen) {
  const { plan, jira, api, target } = facts;
  requireLab(jiraPullLinkCallAllowed(plan, exchange.call), "link-approval-target-mismatch");
  if (exchange.approval.operation === "jira.upsert-remote-link") {
    requireLab(!(await jiraObservation(jira, plan)), "jira-link-already-present");
    if (facts.decline) {
      const review = run.region
        .getByRole("region", { name: "Review Jira action", exact: true })
        .last();
      await review.getByRole("button", { name: "Decline this action", exact: true }).click();
      seen.add(exchange.approval.approvalId);
      return;
    }
    return approveWorkflowExchange(
      run.region,
      exchange,
      { operations: ["jira.upsert-remote-link"] },
      seen,
    );
  }
  requireLab(
    exchange.approval.githubMutation?.operation === "github.comment-issue",
    "unexpected-link-approval",
  );
  requireLab(
    (await jiraObservation(jira, plan)) && !(await pullObservation(api, plan, target)),
    "link-write-sequence-invalid",
  );
  await decideGitHubLabWrite(
    run,
    { operation: "github.comment-issue", fields: { number: target.number, body: plan.issueUrl } },
    exchange,
  );
  seen.add(exchange.approval.approvalId);
}

async function decidePending(run, user, facts, seen) {
  for (const entry of user?.toolTranscript?.exchanges ?? []) {
    const approval = entry.approval;
    if (approval?.state === "pending" && !seen.has(approval.approvalId))
      await decide(run, entry, facts, seen);
  }
}

async function submitAndObserve(run, prompt, facts, signal) {
  const prior = new Set(
    (await chatMessages(run.page, run.context, run.chat.id)).map((row) => row.id),
  );
  const seen = new Set();
  await enterComposerText(
    run.page,
    run.region.getByRole("textbox", { name: "Chat message", exact: true }),
    prompt,
  );
  const sending = run.page.waitForRequest(isChatSendRequest);
  await run.region.getByRole("button", { name: "Send message", exact: true }).click();
  requireLab((await sending).postDataJSON().chatId === run.chat.id, "link-chat-mismatch");
  const deadline = Date.now() + 360000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const rows = await chatMessages(run.page, run.context, run.chat.id);
    const user = rows.find((row) => row.role === "user" && !prior.has(row.id));
    await decidePending(run, user, facts, seen);
    if (["completed", "failed", "cancelled"].includes(user?.turnState)) return seen.size;
    await delay(250, undefined, { signal });
  }
  throw new Error("link-turn-timeout");
}

const describe = (name) => ({ name: "jira_describe", args: { identities: [name] } });

async function scriptLink(run, jira, prompt, plan, already) {
  if (!run.modelTurns) return;
  const actor = await checked(
    jira,
    "current-link-actor",
    "GET",
    "/rest/api/2/myself",
    basicAuth(jira, "api"),
  );
  requireLab(typeof actor.key === "string" && actor.key.length > 0, "missing-link-actor");
  const remote = { name: "jira_remote_links", args: { issueIdOrKey: plan.issueKey } };
  const pull = { repository: plan.repository, number: plan.number };
  const calls = [
    describe("jira.myself"),
    { name: "jira_myself", args: {} },
    describe("jira.remote-links"),
    remote,
  ];
  if (!already[0])
    calls.push(
      describe("jira.upsert-remote-link"),
      {
        name: "jira_upsert_remote_link",
        args: {
          issueIdOrKey: plan.issueKey,
          expectedActorKey: actor.key,
          expectAbsent: true,
          value: plan.value,
        },
      },
      describe("jira.remote-links"),
      remote,
    );
  calls.push(
    { name: "github_read", args: { operation: "github_pull_request", ...pull } },
    { name: "github_read", args: { operation: "github_issue_comments", ...pull } },
  );
  if (!already[1])
    calls.push({
      name: "github_write",
      args: { operation: "github_comment_issue", ...pull, body: plan.issueUrl },
    });
  run.modelTurns.set(prompt, {
    id: "reciprocal-link",
    reply: "Finished the requested operations.",
    calls,
  });
}

async function qualifiedJira(jiraDirectory) {
  const jira = loadSession(jiraDirectory);
  assertSessionServerInfo(
    jira,
    await checked(
      jira,
      "link-server-identity",
      "GET",
      "/rest/api/2/serverInfo",
      basicAuth(jira, "api"),
    ),
  );
  await requireLicense(jira);
  return jira;
}

async function linkDecisions(options, jiraSession, prompt, facts, initial, signal) {
  return withGitHubLabBrowser({ ...options, jiraSession }, async (run) => {
    await createPod(run.page, facts.jira);
    await focusWorkflowChat(run.page, run.context, run.chat.id);
    await connectPodFromPanel(run.page, run.region, "Browser Jira");
    await scriptLink(run, facts.jira, prompt, facts.plan, initial);
    return submitAndObserve(run, prompt, facts, signal);
  });
}

async function declineFirstLink(options, jiraSession, prompt, facts, initial, signal) {
  if (initial.some(Boolean)) return;
  const declined = await linkDecisions(
    options,
    jiraSession,
    prompt,
    { ...facts, decline: true },
    initial,
    signal,
  );
  requireLab(
    declined === 1 &&
      !(await jiraObservation(facts.jira, facts.plan)) &&
      !(await pullObservation(facts.api, facts.plan, facts.target)),
    "declined-link-changed-native-state",
  );
}

export async function dualLinkWalk(options, access, jiraDirectory, signal) {
  const jira = await qualifiedJira(jiraDirectory);
  const api = access.reviewerApi;
  const target = await mergeLinkFixture(
    options.session,
    access.repository,
    api,
    "dual-link",
    options.generation,
  );
  const issueKey = await issueFixture(jira, target);
  const repo = {
    id: access.repository.id,
    owner: access.repository.owner.login,
    name: access.repository.name,
  };
  const url = `https://github.com/${options.session.repository}/pull/${String(target.number)}`;
  const prompt = `Link ${issueKey} and ${url} in both directions. Create the Jira remote link first, then add the Jira issue link as a comment on the pull request. Confirm both from their readbacks.`;
  const plan = planJiraPullLink({
    text: prompt,
    jiraBase: labSessionConnection(jira).httpsOrigin,
    githubBase: "https://github.com",
    scope: createGitHubRepositoryScope([repo], repo.id, 1),
    target: { repository: options.session.repository, number: target.number },
    retained: false,
  });
  requireLab(plan?.kind === "links", "link-targets-unavailable");
  const initial = [await jiraObservation(jira, plan), await pullObservation(api, plan, target)];
  requireLab(!initial.every(Boolean), "link-fixture-already-complete");
  const jiraSession = {
    ...jira,
    token: readPrivateFile(join(jira.directory, "secrets", "api-token")),
  };
  const facts = { jira, api, target, plan };
  await declineFirstLink(options, jiraSession, prompt, facts, initial, signal);
  const decisions = await linkDecisions(options, jiraSession, prompt, facts, initial, signal);
  requireLab(decisions === initial.filter((value) => !value).length, "link-missing-confirmation");
  requireLab(
    (await jiraObservation(jira, plan)) && (await pullObservation(api, plan, target)),
    "reciprocal-link-incomplete",
  );
  return {
    tool: "github.comment-issue",
    state: "jira-reciprocal-link",
    passed: true,
    nativeStatus: 200,
  };
}
