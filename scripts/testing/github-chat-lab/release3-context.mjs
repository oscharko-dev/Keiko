import { randomBytes } from "node:crypto";
import { URLSearchParams } from "node:url";
import { selectAccessMode } from "../jira-chat-lab/browser-connections.mjs";
import { walkGitHubTurn } from "./everyday-browser-context.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { requireLab } from "./lab-session.mjs";
import { persistedTypedTerminals } from "./release3-evidence.mjs";

/** Switch the open Chat's access mode through the connectors panel and read it back from the app. */
export async function useAccessMode(browser, mode) {
  await selectAccessMode(browser.page, browser.region, mode);
  const query = new URLSearchParams({
    projectPath: browser.context.projectPath,
    id: browser.chat.id,
  });
  const response = await browser.page.request.get(`/api/chats?${query.toString()}`);
  requireLab(response.ok(), "chat-access-mode-unavailable");
  const { chats } = await response.json();
  requireLab(chats[0]?.effectiveToolMode === mode, "chat-access-mode-mismatch");
}

function verdict(outcome) {
  if (outcome === true) return { passed: true, extra: {} };
  const passed = typeof outcome === "object" && outcome !== null && outcome.passed === true;
  return { passed, extra: passed ? (outcome.extra ?? {}) : {} };
}

/**
 * The context one Release 3 walk shares: the lab, the unique run prefix, independent native reads
 * with the reviewer's own credential, and `step`, which sends one person's sentence through the
 * ordinary Chat, answers its card, checks the result against GitHub and counts the persisted
 * terminal event.
 */
export function release3Context(lab, browser, session, signal, cases, record) {
  const root = "/repos/" + lab.repository.full_name;
  const api = lab.reviewerApi;
  const prefix = "keiko-lab-r3-" + randomBytes(12).toString("hex");
  const native = async (suffix, options, status = 200) =>
    expectGitHub(await api(root + suffix, options), status, "native-readback-failed");
  return {
    lab,
    session,
    root,
    api,
    native,
    prefix,
    signal,
    browser,
    mode: "governed-assist",
    async setMode(mode) {
      await useAccessMode(browser, mode);
      this.mode = mode;
    },
    async step(id, scenario, check) {
      signal.throwIfAborted();
      const before = persistedTypedTerminals(browser.state, scenario);
      process.stderr.write(JSON.stringify({ fixture: id, state: "started" }) + "\n");
      const { data, decisionCount } = await walkGitHubTurn(browser, scenario, signal);
      const { passed, extra } = verdict(await check(data));
      requireLab(passed, "independent-native-readback-mismatch");
      requireLab(
        persistedTypedTerminals(browser.state, scenario) === before + 1,
        "typed-terminal-count-mismatch",
      );
      cases.push({
        fixture: id,
        tool: scenario.operation,
        state: this.mode,
        decisionCount,
        passed: true,
        persisted: true,
        ...extra,
      });
      record();
      process.stderr.write(JSON.stringify(cases.at(-1)) + "\n");
      return data;
    },
  };
}
