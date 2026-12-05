import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { BROWSER_MODEL_ID } from "./browser-model-fixture.mjs";
import { channel } from "node:diagnostics_channel";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { withGitHubLabBrowser, walkGitHubTurn } from "./everyday-browser-context.mjs";
import { runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { loadLabSession, labSessionSecrets, requireLab } from "./lab-session.mjs";
import { preflight } from "./preflight.mjs";
import { withResourceGuard } from "./resources.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { issueWalk } from "./everyday-issue-walk.mjs";
import { searchWalk } from "./everyday-search-walk.mjs";
import { addOutsideRepository } from "./reads-browser.mjs";
import { pullWalk, branchWalk, reviewWalk } from "./everyday-pull-walk.mjs";

const OPERATION = "github-everyday-browser";
const WALKS = {
  issues: issueWalk,
  searches: searchWalk,
  branches: branchWalk,
  pulls: pullWalk,
  reviews: reviewWalk,
};

async function observedRequests(turn) {
  const requests = channel("undici:request:create");
  let count = 0;
  const observe = ({ request }) => {
    if (String(request.origin) === "https://api.github.com") count += 1;
  };
  requests.subscribe(observe);
  try {
    const data = await turn();
    return { data, count };
  } finally {
    requests.unsubscribe(observe);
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
      process.stderr.write(JSON.stringify({ fixture: id, state: "started" }) + "\n");
      const { data, count } = await observedRequests(() =>
        walkGitHubTurn(browser, scenario, signal),
      );
      if (scenario.observeNative)
        requireLab(scenario.refusal ? count === 0 : count > 0, "native-request-count-mismatch");
      requireLab(await check(data), "independent-native-readback-mismatch");
      cases.push({
        fixture: id,
        tool: scenario.operation,
        passed: true,
        ...(scenario.observeNative && scenario.refusal ? { outsideRequests: count } : {}),
      });
      record();
      process.stderr.write(JSON.stringify(cases.at(-1)) + "\n");
      return data;
    },
  };
}

async function main([directory, configPath, model, group = "all", ...rest]) {
  requireLab(
    directory &&
      configPath &&
      model &&
      !rest.length &&
      (group === "all" || Object.hasOwn(WALKS, group)),
    "everyday-browser-arguments-required",
  );
  const session = loadLabSession(directory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const verified = await preflight(session, { signal });
      const cases = [];
      return withGitHubLabBrowser({ session, configPath, model }, async (browser) => {
        const receipt = (passed) =>
          checkedLabEvidence(
            {
              operation: OPERATION,
              fixture: group,
              model:
                model === BROWSER_MODEL_ID
                  ? "scripted"
                  : ["keiko-gemma4-31b-8bit", "keiko-qwen36-35b-8bit"].includes(model)
                    ? model
                    : "verified-local",
              modelDigest: createHash("sha256").update(model).digest("hex"),
              preflightComplete: true,
              cases,
              passed,
            },
            labSessionSecrets(session),
          );
        const record = () =>
          privateJson(join(browser.state, "everyday-evidence.json"), receipt(false));
        const ctx = walkContext(verified, browser, session, signal, cases, record);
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
