import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { URL } from "node:url";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { connectedScopeFingerprint } from "../../../../packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.ts";
import {
  activateChatModel,
  E2E_CHAT_MODEL_ID,
} from "../../../../tests/e2e/support/chat-model-activation.ts";
import { plantDirectoryRedirect } from "../../../../tests/support/symlink-fixture.ts";
import { assertTheme } from "../desktop/chat.mjs";
import { check } from "../desktop/proof.mjs";

const headers = { "X-Keiko-CSRF": "1" };

async function project(page, root, label) {
  const path = join(root, label);
  mkdirSync(join(path, "docs", "nested"), { recursive: true });
  writeFileSync(join(path, label + ".ts"), "export const " + label + " = true;\n");
  writeFileSync(join(path, "docs", label + ".ts"), "export const " + label + " = true;\n");
  writeFileSync(
    join(path, "docs", "nested", label + ".ts"),
    "export const " + label + " = true;\n",
  );
  const canonical = realpathSync(path);
  const reply = await page.request.post("/api/projects", {
    headers,
    data: { path: canonical, name: label },
  });
  check(reply.ok(), "files-project");
  return canonical;
}

export function replace({ alias, first, second }) {
  check(lstatSync(alias).isSymbolicLink() && realpathSync(alias) === first, "files-start-root");
  rmSync(alias);
  plantDirectoryRedirect(second, alias);
  check(realpathSync(alias) === second, "files-fixture-replacement");
}

async function createChat(page, root) {
  const created = await page.request.post("/api/chats", {
    headers,
    data: { projectPath: root, title: "Release sources", selectedModel: E2E_CHAT_MODEL_ID },
  });
  check(created.status() === 201, "files-chat");
  const { chat } = await created.json();
  return chat;
}

function rootScope(root, connectedAtMs) {
  return { kind: "workspace-root", root, relativePaths: [], connectedAtMs };
}

async function setScopes(page, chat, scopes) {
  const patched = await page.request.patch("/api/chats?id=" + encodeURIComponent(chat.id), {
    headers,
    data: { connectedScopes: scopes },
  });
  check(patched.ok(), "files-binding");
  return (await patched.json()).chat;
}

async function bind(page, root) {
  const chat = await createChat(page, root);
  const bound = await setScopes(page, chat, [rootScope(root, 1)]);
  const fingerprint = connectedScopeFingerprint(bound.connectedScopes[0]);
  check(fingerprint && bound.connectedScopes.length === 1, "files-ack");
  return { id: bound.id, title: bound.title, projectPath: root, fingerprint };
}

function layout(root, chat, suffix, y, pinsRepository = true) {
  const windows = [
    {
      id: "sources" + suffix,
      type: "files",
      x: 28,
      y,
      w: 590,
      h: 740,
      z: 10,
      cfg: { root, ...(pinsRepository ? { rootBinding: "coding-repository" } : {}) },
      max: false,
    },
    {
      id: "bound" + suffix,
      type: "chat",
      x: 640,
      y,
      w: 730,
      h: 740,
      z: 11,
      cfg: { chatId: chat.id, title: chat.title, projectPath: chat.projectPath },
      max: false,
    },
  ];
  const edge =
    chat.fingerprint === undefined
      ? []
      : [
          {
            id: "lab-edge" + suffix,
            a: "sources" + suffix,
            b: "bound" + suffix,
            boundChatWindowId: "bound" + suffix,
            boundScopeElided: true,
            boundScopeFingerprint: chat.fingerprint,
          },
        ];
  return { windows, edges: edge };
}

export async function seedFilesLayout(page, layouts) {
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const initial = await page.addInitScript(
    ({ keys, layout, connection }) => {
      globalThis.localStorage.setItem(keys.workspace, JSON.stringify(layout));
      globalThis.localStorage.setItem(keys.connections, JSON.stringify(connection));
    },
    {
      keys: storageKeys,
      layout: layouts.flatMap((item) => item.windows),
      connection: layouts.flatMap((item) => item.edges),
    },
  );
  try {
    await page.goto("/");
  } finally {
    await initial.dispose();
  }
}

export async function waitForCanonicalWatch(page, root) {
  const ready = await page.waitForResponse(
    (response) => {
      const { pathname, searchParams } = new URL(response.url());
      const selected = searchParams.get("root");
      return (
        pathname === "/api/editor/workspace-watch/events" &&
        selected !== null &&
        normalize(selected) === normalize(root) &&
        response.request().resourceType() === "eventsource"
      );
    },
    { timeout: 5000 },
  );
  // The installed BFF opens the stream after registering the subscriber and starting its watcher.
  check(
    ready.ok() && /^text\/event-stream(?:\s*;|$)/u.test(ready.headers()["content-type"] ?? ""),
    "files-watch-not-ready",
  );
}

export async function sourceFixture({ page, root, theme }, useAlias) {
  const first = await project(page, root, "original");
  const second = await project(page, root, "replacement");
  const alias = join(root, "current");
  if (useAlias) plantDirectoryRedirect(first, alias);
  await activateChatModel(page.request);
  // Restore a canonical edge for the ordinary selection case. The alias case
  // connects after the first native read so its initial Chat ACK names that
  // canonical folder and leaves the Files window's requested alias intact.
  const chat = useAlias ? await createChat(page, first) : await bind(page, first);
  const requestedRoot = useAlias ? alias : first;
  await Promise.all([
    waitForCanonicalWatch(page, first),
    seedFilesLayout(page, [layout(requestedRoot, chat, "", 38, !useAlias)]),
  ]);
  await assertTheme(page, theme);
  const files = page.locator('[data-window-id="sources"]');
  const bound = page.locator('[data-window-id="bound"]');
  const pill = bound.locator("[data-source-trigger]");
  await expect(files.locator('.tr-file[data-path="original.ts"]')).toBeVisible();
  if (useAlias) await connectFiles(files, bound);
  await expect(pill).toHaveText(/Folder:/u);
  const scopes = async () => {
    const reply = await page.request.get("/api/chats", { params: { projectPath: first } });
    check(reply.ok(), "files-read-scope");
    return (await reply.json()).chats.find((item) => item.id === chat.id).connectedScopes;
  };
  return { page, first, second, alias, requestedRoot, files, bound, pill, scopes, chat };
}

export async function prepareFilesWindows(
  { page, root, theme },
  { useAlias, directory, count = 1 },
) {
  const first = await project(page, root, "original");
  const second = await project(page, root, "replacement");
  const alias = join(root, "current");
  if (useAlias) plantDirectoryRedirect(first, alias);
  const requestedRoot = useAlias ? alias : first;
  const windows = Array.from({ length: count }, (_, index) => ({
    id: "lab-files-" + index,
    type: "files",
    x: 28 + index * 610,
    y: 38,
    w: 570,
    h: 720,
    z: index + 1,
    cfg: { root: requestedRoot, rootBinding: "coding-repository", activeDirectoryPath: directory },
    max: false,
  }));
  const frames = windows.map(({ id }) => page.locator('[data-window-id="' + id + '"]'));
  return {
    page,
    first,
    second,
    alias,
    requestedRoot,
    frames,
    files: frames[0],
    async open() {
      await seedFilesLayout(page, [{ windows, edges: [] }]);
      await assertTheme(page, theme);
    },
  };
}

export async function connectFiles(files, bound) {
  await files.getByRole("button", { name: /^Connect .* from right edge$/u }).press("Enter");
  await expect(bound).toHaveAttribute("data-conn", "valid");
  await bound.press("Enter");
}

export async function publishWorkspaceReplay(page, transform) {
  const saved = await page.request.get("/api/workspace/state");
  check(saved.ok(), "files-replay-workspace");
  const { workspace } = await saved.json();
  const revision = saved.headers().etag;
  check(revision && workspace.storageId, "files-replay-workspace-revision");
  const { windows, edges } = transform(workspace);
  const response = await page.request.put("/api/workspace/state", {
    headers: {
      ...headers,
      "If-Match": revision,
      "X-Keiko-Workspace-Storage": workspace.storageId,
    },
    data: { windows, connections: edges },
  });
  check(response.ok(), "files-replay-workspace-write");
  return (await response.json()).workspace;
}

export async function unboundSource({ page, root, theme }, separateWindows = false) {
  const projectRoot = await project(page, root, "regeneration");
  const chat = await createChat(page, projectRoot);
  const arranged = layout(projectRoot, chat, "-regeneration", 38);
  if (separateWindows) arranged.windows[0].w = 420;
  await seedFilesLayout(page, [arranged]);
  await assertTheme(page, theme);
  const control = sourceControls(page, chat, projectRoot, "-regeneration");
  await expect(control.files.locator('.tr-dir-enter[data-path="docs"]')).toBeVisible();
  return control;
}

export async function independentSources({ page, root, theme }) {
  await page.setViewportSize({ width: 1440, height: 1800 });
  const first = await project(page, root, "original");
  const second = await project(page, root, "replacement");
  await activateChatModel(page.request);
  const left = await createChat(page, first);
  const right = await createChat(page, second);
  await seedFilesLayout(page, [
    layout(first, left, "-first", 38),
    layout(second, right, "-second", 830),
  ]);
  await assertTheme(page, theme);
  const controls = [
    sourceControls(page, left, first, "-first"),
    sourceControls(page, right, second, "-second"),
  ];
  for (const { files, bound } of controls) {
    await expect(files.locator('.tr-dir-enter[data-path="docs"]')).toBeVisible();
    await connectFiles(files, bound);
    await expect(bound.locator("[data-source-trigger]")).toContainText("Folder:");
  }
  return controls;
}

function recoveryLayout(activeRoot, legacyRoot, chat, fingerprint) {
  const { windows, edges } = layout(activeRoot, { ...chat, fingerprint }, "-recovery", 38);
  const [active, bound] = windows;
  const legacy = {
    ...active,
    id: "sources-legacy",
    x: 1500,
    w: 400,
    cfg: { root: legacyRoot, rootBinding: "coding-repository" },
  };
  return {
    windows: [{ ...active, w: 410 }, { ...bound, x: 620, w: 660 }, legacy],
    edges: [
      ...edges,
      {
        id: "lab-edge-legacy",
        a: legacy.id,
        b: bound.id,
        boundChatWindowId: bound.id,
        boundScopeElided: true,
      },
    ],
  };
}

export async function sameChatSources({ page, root, theme }) {
  await page.setViewportSize({ width: 1940, height: 1000 });
  const active = await project(page, root, "active");
  const retained = await project(page, root, "retained");
  const legacy = await project(page, root, "legacy");
  await activateChatModel(page.request);
  const created = await createChat(page, active);
  const chat = await setScopes(page, created, [rootScope(retained, 1), rootScope(active, 2)]);
  const baseline = chat.connectedScopes;
  check(baseline.length === 2, "files-recovery-baseline");
  const activeScope = baseline.find((scope) => scope.root === active);
  check(activeScope, "files-recovery-baseline");
  const fingerprint = connectedScopeFingerprint(activeScope);
  check(fingerprint, "files-recovery-fingerprint");
  // Legacy restored edge has no binding digest, while the other mounted edge carries a BFF ACK.
  await seedFilesLayout(page, [recoveryLayout(active, legacy, chat, fingerprint)]);
  await assertTheme(page, theme);
  const control = sourceControls(page, chat, active, "-recovery");
  const legacyFiles = page.locator('[data-window-id="sources-legacy"]');
  for (const files of [control.files, legacyFiles])
    await expect(files.locator('.tr-dir-enter[data-path="docs"]')).toBeVisible();
  return { ...control, baseline, legacyFiles, roots: [active, retained, legacy] };
}

async function holdMountedChatSave(page, windowId) {
  // Keep the installed workspace PUT behind a browser-side gate before native fetch. Its real
  // body, session, and cancellation signal survive the delay.
  await page.addInitScript((targetId) => {
    Object.defineProperty(globalThis.navigator, "webdriver", {
      configurable: true,
      get: () => false,
    });
    const fetch = globalThis.fetch;
    const gate = new Promise((release) =>
      globalThis.addEventListener("files-lab-release-chat-save", release, { once: true }),
    );
    globalThis.fetch = async (input, init) => {
      if (
        input === "/api/workspace/state" &&
        init?.method === "PUT" &&
        typeof init.body === "string"
      ) {
        const { windows } = JSON.parse(init.body);
        const saved = windows.find(({ id }) => id === targetId);
        if (typeof saved?.cfg.chatId === "string") {
          globalThis.document.documentElement.dataset.heldChatSave = "true";
          await gate;
        }
      }
      return fetch.call(globalThis, input, init);
    };
  }, windowId);
}

export async function releaseMountedChatSave(page) {
  await page.evaluate(() =>
    globalThis.dispatchEvent(new globalThis.Event("files-lab-release-chat-save")),
  );
}

async function readMountedChat(page, root, key, windowId) {
  let id;
  await expect
    .poll(async () => {
      id = await page.evaluate(
        ({ key, windowId }) =>
          JSON.parse(globalThis.localStorage.getItem(key) ?? "[]").find(
            (window) => window.id === windowId,
          )?.cfg.chatId,
        { key, windowId },
      );
      return id;
    })
    .toBeTruthy();
  const reply = await page.request.get("/api/chats", { params: { id, projectPath: root } });
  check(reply.ok(), "files-mounted-chat-read");
  const chat = (await reply.json()).chats.find((row) => row.id === id);
  check(chat, "files-mounted-chat");
  return chat;
}

export async function mountBeforeChatSave({ page, root, theme }) {
  const projectRoot = await project(page, root, "mounted-persistence");
  await activateChatModel(page.request);
  const suffix = "-mounted";
  const pending = layout(
    projectRoot,
    { projectPath: projectRoot, title: "Mounted Files" },
    suffix,
    38,
  );
  const [files, chatWindow] = pending.windows;
  files.w = 420;
  chatWindow.cfg.newChatRequestId = randomUUID();
  await holdMountedChatSave(page, chatWindow.id);
  await publishWorkspaceReplay(page, () => pending);
  await page.goto("/");
  await assertTheme(page, theme);
  await expect(page.locator('html[data-held-chat-save="true"]')).toHaveCount(1);
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const chat = await readMountedChat(page, projectRoot, storageKeys.workspace, chatWindow.id);
  const control = sourceControls(page, chat, projectRoot, suffix);
  await expect(control.composer).toBeVisible();
  return { control, storageKeys };
}

function sourceControls(page, chat, root, suffix) {
  const files = page.locator('[data-window-id="sources' + suffix + '"]');
  const bound = page.locator('[data-window-id="bound' + suffix + '"]');
  const composer = bound.getByRole("textbox", { name: "Chat message" });
  const send = bound.getByRole("button", { name: "Send message", exact: true });
  return { files, bound, composer, send, chat, root, suffix };
}
