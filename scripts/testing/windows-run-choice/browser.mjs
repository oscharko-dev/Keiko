import { URL, URLSearchParams } from "node:url";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { activityLogLines, assertNpmRuntimeReadiness } from "../../lib/customer-shape-evidence.mjs";
import {
  activateModel,
  lifecycle,
  reservePort,
} from "../qualify-coding-workbench-customer-shape.mjs";
import { CSRF_HEADERS, mintPairing } from "../coding-workbench-lab/lab-common.mjs";
import {
  openPairedWorkbench,
  selectCheckout,
  reopenWorkbench,
} from "../coding-workbench-lab/wb-ui.mjs";
import { scriptedModel } from "./model.mjs";

export const model = CUSTOMER_SHAPE_MODEL;

export async function api(page, method, path, data) {
  const response = await page.request.fetch(path, { method, headers: CSRF_HEADERS, data });
  if (!response.ok()) throw new Error("product response " + response.status());
  return response.json();
}

async function pair(page, secret, repo) {
  const { fragment } = await mintPairing({ KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret });
  await openPairedWorkbench(page, fragment, repo);
}

// Exercise the normal launcher journey from an empty browser context. The POST
// acknowledges even a refusal. Read the resulting workspace status and denial event.
export async function freshBrowser(context) {
  const { browser, origin, secret } = context;
  const peer = await browser.newContext({ baseURL: origin });
  try {
    const fresh = await peer.newPage();
    const { fragment } = await mintPairing({ KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret });
    const paired = fresh.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/coding-workbench/app-session/pair",
    );
    await fresh.goto("/" + fragment);
    expect((await paired).status()).toBe(200);
    const state = await fresh.request.get("/api/workspace/state");
    if (state.status() === 200) return "paired";
    if (![401, 403].includes(state.status())) throw new Error("indeterminate browser");
    return "declined";
  } finally {
    await peer.close();
  }
}

export async function notice(ctx, initial, report) {
  const { page, displays } = ctx;
  const item = page.getByTestId("coding-runtime-process-guard");
  if (process.platform === "win32") {
    const claims = await displays.readAfter(0);
    if (initial && !ctx.visibleBeforeReload) throw new Error("first notice missing");
    await expect(item).toHaveCount(0);
    report.check(initial ? "notice" : "restart", claims.filter(Boolean).length === Number(initial));
  } else {
    if (displays.count()) throw new Error("Windows notice on Mac");
  }
  await expect(page.getByTestId("windows-run-choice")).toHaveCount(0);
  const old = await page.request.get(
    "/api/coding-workbench/windows-run-choice?" +
      new URLSearchParams({ repositoryPath: ctx.repo }).toString(),
  );
  if (old.status() !== 404) throw new Error("old setting still active");
}

async function startServer(project, stateDir, twin) {
  const config = join(project, "gateway.json");
  const port = await reservePort();
  const secret = randomBytes(32).toString("hex");
  const cli = lifecycle(project, stateDir, port, config, secret, { npmRuntime: true });
  writeCustomerShapeGatewayConfig(config, twin.baseUrl);
  cli("start");
  return { secret, origin: "http://127.0.0.1:" + port, cli };
}

async function closeInitial(page, initial, version) {
  // openPairedWorkbench already navigated to the Workbench. Capture and close
  // the one notice there, before the next navigation discards the first DOM.
  let visibleBeforeReload = false;
  if (process.platform === "win32" && initial && version !== undefined) {
    const item = page.getByTestId("coding-runtime-process-guard");
    await expect(item).toBeVisible();
    await expect(item).toContainText("Windows account");
    await expect(item).toContainText("mode you choose");
    await item.getByRole("button", { name: /close/iu }).click();
    await expect(item).toHaveCount(0);
    visibleBeforeReload = true;
  }
  return visibleBeforeReload;
}
function watchDisplays(page) {
  const displays = [];
  page.on("response", (response) => {
    if (
      new URL(response.url()).pathname === "/api/coding-workbench/protection-notice" &&
      response.request().method() === "PUT" &&
      response.request().postDataJSON()?.shown === true
    ) {
      // Headers can arrive before a navigation destroys the response body. Handle
      // rejection immediately and fail the receipt when the observation is read.
      displays.push(
        response
          .json()
          .then((body) => (response.ok() ? body?.show : undefined))
          .catch(() => undefined),
      );
    }
  });
  async function readAfter(before) {
    await expect.poll(() => displays.length).toBeGreaterThan(before);
    const claims = await Promise.all(displays);
    if (claims.some((value) => typeof value !== "boolean")) throw new Error("notice result");
    return claims;
  }
  return { count: () => displays.length, readAfter };
}

async function openProduct(context, version) {
  const { browser, origin, secret, repo, mode } = context;
  const page = await browser.newPage({
    baseURL: origin,
    viewport: { width: 1600, height: 1300 },
    locale: "en-US",
  });
  const displays = watchDisplays(page);
  await pair(page, secret, repo);
  await selectCheckout(page, repo, "main");
  if (version !== undefined) {
    const ready = await api(
      page,
      "GET",
      "/api/coding-workbench/runtime/readiness?requestedMode=" + mode.id,
    );
    assertNpmRuntimeReadiness({ status: 200, json: ready }, version);
    await activateModel(page);
  }
  const visibleBeforeReload = await closeInitial(page, context.initial, version);
  const observeWindows = process.platform === "win32" && version !== undefined;
  if (observeWindows) await displays.readAfter(0);
  const before = displays.count();
  const workbench = await reopenWorkbench(page);
  if (observeWindows) await displays.readAfter(before);
  await expect(page.getByText("Run without the Windows sandbox?", { exact: true })).toHaveCount(0);
  const opened = { ...context, page, workbench, displays, visibleBeforeReload, helperQuestions: 0 };
  page.on("response", (response) => {
    if (
      new URL(response.url()).pathname === "/api/coding-workbench/runtime/runs" &&
      response.request().method() === "POST" &&
      !response.ok()
    ) {
      void response
        .json()
        .then((body) => {
          if (JSON.stringify(body).includes("unprotected-choice-required"))
            opened.helperQuestions++;
        })
        .catch(() => {
          opened.helperQuestions++;
        });
    }
  });
  return opened;
}

export async function product(
  { project, repo, version, mode, stateDir, policy, shell, initial },
  run,
) {
  mkdirSync(stateDir, { recursive: true });
  const script = scriptedModel(policy, shell);
  const twin = await startCustomerShapeLiteLlmTwin({ nextTool: script.nextTool });
  try {
    const { origin, secret, cli } = await startServer(project, stateDir, twin);
    let observed;
    try {
      const browser = await chromium.launch({
        headless: true,
        ...(process.platform === "win32" ? { channel: "msedge" } : {}),
      });
      try {
        const ctx = {
          origin,
          secret,
          browser,
          repo,
          script,
          initial,
          policy,
          mode,
          lines: () => activityLogLines(stateDir),
        };
        observed = await run(await openProduct(ctx, version));
      } finally {
        await browser.close();
      }
    } finally {
      cli("stop");
    }
    return { observed, lines: activityLogLines(stateDir) };
  } finally {
    await twin.close();
  }
}
