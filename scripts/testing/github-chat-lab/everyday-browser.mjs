import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BROWSER_MODEL_ID } from "./browser-model-fixture.mjs";
import { channel } from "node:diagnostics_channel";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { withGitHubLabBrowser, walkGitHubTurn } from "./everyday-browser-context.mjs";
import { runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence, labModelEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { loadLabSession, labSessionSecrets, requireLab } from "./lab-session.mjs";
import { preflight } from "./preflight.mjs";
import { withResourceGuard } from "./resources.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { persistedTerminals } from "./everyday-browser-evidence.mjs";
import { bodyWalk, issueWalk } from "./everyday-issue-walk.mjs";
import { searchWalk } from "./everyday-search-walk.mjs";
import { addOutsideRepository } from "./reads-browser.mjs";
import { pullWalk, branchWalk, reviewWalk } from "./everyday-pull-walk.mjs";

const OPERATION = "github-everyday-browser";
const MODES = new Set(["governed-assist", "supervised-coding", "autonomous-delivery"]);
const TEXT_READBACK = new Set(["title-trimmed", "title-as-sent", "lf-normalized", "crlf-retained"]);
const WALKS = {
  issues: issueWalk,
  bodies: bodyWalk,
  searches: searchWalk,
  branches: branchWalk,
  pulls: pullWalk,
  reviews: reviewWalk,
};

async function observedRequests(turn) {
  const requests = channel("undici:request:create");
  const pinned = channel("http.client.request.start");
  let count = 0;
  const observe = ({ request }) => {
    if (String(request.origin) === "https://api.github.com") count += 1;
  };
  const observePinned = ({ request }) => {
    if (request.getHeader("host") === "api.github.com") count += 1;
  };
  pinned.subscribe(observePinned);
  requests.subscribe(observe);
  try {
    const observed = await turn();
    return { ...observed, count };
  } finally {
    requests.unsubscribe(observe);
    pinned.unsubscribe(observePinned);
  }
}

function walkContext(lab, browser, session, signal, cases, record) {
  const repository = lab.repository.full_name;
  const root = "/repos/" + repository;
  const api = lab.reviewerApi;
  const tag = randomBytes(12).toString("hex");
  return {
    lab,
    session,
    root,
    api,
    tag,
    signal,
    addOutsideRepository: () => addOutsideRepository(browser.page, browser),
    native: async (suffix, options, status = 200) =>
      expectGitHub(await api(root + suffix, options), status, "native-readback-failed"),
    async step(id, scenario, check) {
      signal.throwIfAborted();
      const before = persistedTerminals(browser.state, scenario);
      process.stderr.write(JSON.stringify({ fixture: id, state: "started" }) + "\n");
      const { data, decisionCount, count } = await observedRequests(() =>
        walkGitHubTurn(browser, scenario, signal),
      );
      if (scenario.observeNative)
        requireLab(scenario.refusal ? count === 0 : count > 0, "native-request-count-mismatch");
      const nativeReadback = await check(data);
      requireLab(
        nativeReadback === true || TEXT_READBACK.has(nativeReadback),
        "independent-native-readback-mismatch",
      );
      requireLab(
        persistedTerminals(browser.state, scenario) === before + 1,
        "typed-terminal-count-mismatch",
      );
      cases.push({
        fixture: id,
        tool: scenario.operation,
        decisionCount,
        passed: true,
        persisted: true,
        ...(TEXT_READBACK.has(nativeReadback) ? { state: nativeReadback } : {}),
        ...(scenario.observeNative && scenario.refusal ? { outsideRequests: count } : {}),
      });
      record();
      process.stderr.write(JSON.stringify(cases.at(-1)) + "\n");
      return data;
    },
  };
}

const SMOKE_WALKS = new Set(["smoke", "smoke-rename"]);

function validWalk(group, mode) {
  return (
    MODES.has(mode) &&
    (mode === "governed-assist" || SMOKE_WALKS.has(group)) &&
    (group === "all" || SMOKE_WALKS.has(group) || Object.hasOwn(WALKS, group))
  );
}

function labReceipt(session, modelFields, fixture, state, cases, passed) {
  return checkedLabEvidence(
    {
      operation: OPERATION,
      ...modelFields,
      fixture,
      state,
      preflightComplete: true,
      cases,
      passed,
    },
    labSessionSecrets(session),
  );
}

async function main([
  directory,
  configPath,
  model,
  group = "all",
  mode = "governed-assist",
  ...rest
]) {
  requireLab(
    directory && configPath && model && !rest.length && validWalk(group, mode),
    "everyday-browser-arguments-required",
  );
  const modelFields = labModelEvidence(model, BROWSER_MODEL_ID);
  const session = loadLabSession(directory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const verified = await preflight(session, { signal });
      const cases = [];
      return withGitHubLabBrowser({ session, configPath, model, mode }, async (browser) => {
        const receipt = (passed) => labReceipt(session, modelFields, group, mode, cases, passed);
        const record = () =>
          privateJson(join(browser.state, "everyday-evidence.json"), receipt(false));
        const ctx = walkContext(verified, browser, session, signal, cases, record);
        if (SMOKE_WALKS.has(group))
          await issueWalk(ctx, {
            createOnly: true,
            expectNoApproval: mode === "autonomous-delivery",
            rename: group === "smoke-rename",
          });
        for (const [name, walk] of Object.entries(WALKS))
          if (group === "all" || group === name) await walk(ctx);
        const result = receipt(true);
        privateJson(join(browser.state, "everyday-evidence.json"), result);
        return result;
      });
    }),
  );
}
await runLabCommand(import.meta.url, OPERATION, main);
