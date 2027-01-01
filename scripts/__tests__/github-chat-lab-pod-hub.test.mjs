import { expect, it, vi } from "vitest";
import { openPodForm, openPodHub } from "../testing/github-chat-lab/settings-browser.mjs";
import { bindByLasso, createPod, githubPodCard } from "../testing/github-chat-lab/pods-browser.mjs";

vi.mock("../testing/jira-chat-lab/browser-workflow-turn.mjs", () => ({
  focusWorkflowChat: (page) => ({ region: page.chat }),
}));

// The hub starts with no GitHub group. The creation dialog lives outside the list.
// The rendered control names are also exercised by ConnectorGraph and GitHubPodsPanel.
function pageWithHub(open, detail = false, pressed = open) {
  const events = [];
  function locator(label) {
    return {
      getByRole(role, { name }) {
        const accessibleName =
          [
            "GitHub Repositories, live from GitHub",
            "Connect Browser GitHub from right edge",
            "Connect Chat from left edge",
          ].find((candidate) => name instanceof RegExp && name.test(candidate)) ?? String(name);
        return locator(label + "/" + role + ":" + accessibleName);
      },
      getByTestId: (id) => locator(label + "/" + id),
      or: () => ({ first: () => ({ waitFor: () => undefined }) }),
      focus: () => undefined,
      filter: () => locator(label),
      locator,
      and: (other) => other,
      page: () => locator("page"),
      isVisible: () => (label.endsWith("All pods") ? open && !detail : detail),
      getAttribute: () => String(pressed),
      getByLabel: (name) => locator("input:" + name),
      fill: () => events.push("fill " + label),
      count: () => 0,
      click: () => events.push("click " + label),
      press: (key) => events.push(key + " " + label),
      waitFor: () => events.push("wait " + label),
    };
  }
  return { ...locator("page"), chat: locator("chat"), events };
}

it.each([true, false])(
  "creates GitHub through the kind menu even when the group is absent (open %s)",
  async (open) => {
    const page = pageWithHub(open);
    await openPodForm(page);
    expect(page.events).toEqual([
      ...(open ? [] : ["click page/button:Knowledge Pods"]),
      "wait page/region:All pods",
      "click page/button:Create pod",
      "click page/menuitem:GitHub Repositories, live from GitHub",
      "wait page/dialog:Connect GitHub/form:Create GitHub Pod",
    ]);
  },
);

it("places the selected GitHub row, waits for a valid target and completes the edge", async () => {
  const page = pageWithHub(true);
  const card = githubPodCard(await openPodHub(page));
  await bindByLasso(page, card, { id: "second" }, {});
  const actions = page.events.join("\n");
  expect(actions).toContain(
    "page/region:All pods/region:GitHub/github-pod/button:More actions: Browser GitHub",
  );
  expect(actions).toContain("menuitem:Place on canvas");
  expect(page.events.slice(-4)).toEqual([
    "Enter .window/button:Connect Browser GitHub from right edge",
    'wait [data-conn="valid"]',
    "Enter chat/button:Connect Chat from left edge",
    "wait .conn-path:not(.conn-temp)",
  ]);
});

it("returns from a restored detail before using the list", async () => {
  const page = pageWithHub(true, true);
  await openPodHub(page);
  expect(page.events).toEqual([
    "click page/button:Back to all Knowledge Pods",
    "wait page/region:All pods",
  ]);
});

it("restores a minimized hub whose rail button is still pressed", async () => {
  const page = pageWithHub(false, false, true);
  await openPodHub(page);
  expect(page.events[0]).toBe("click page/button:Knowledge Pods");
});

it("uses the current GitHub labels and waits for verification before selecting a repository", async () => {
  const page = pageWithHub(true);
  page.waitForResponse = async () => ({
    status: () => 200,
    json: () => ({ status: "saved", connection: { id: "synthetic" } }),
  });
  await expect(createPod(page, "fixture", "org/one")).rejects.toThrow("lab-repository-not-listed");
  expect(page.events.filter((line) => line.startsWith("fill "))).toEqual([
    "fill input:Name",
    "fill input:Address",
    "fill input:Access token",
  ]);
  expect(page.events).toContain('wait [aria-busy="false"]');
});
