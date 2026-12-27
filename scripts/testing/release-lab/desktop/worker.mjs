import { createHash } from "node:crypto";
import { URL } from "node:url";
import { assertTheme, navigateSettings } from "./chat.mjs";
import { check, assertShell, mustReject } from "./proof.mjs";

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// APIRequestContext reaches the installed origin directly, outside the browser's
// service worker. It supplies the independent HTML and chunk byte reference.
async function installedShell(request) {
  const response = await request.get("/");
  check(response.ok(), "desktop-shell-missing");
  const source = await response.text();
  const scripts = [
    ...source.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"[^>]*>/gu),
  ];
  const paths = scripts.filter(([tag]) => !/nomodule/iu.test(tag)).map(([, path]) => path);
  check(paths.length > 0, "desktop-shell-no-chunks");
  const chunks = await Promise.all(
    paths.map(async (path) => {
      const asset = await request.get(path);
      check(asset.ok(), "desktop-installed-chunk");
      return digest(await asset.body());
    }),
  );
  return { paths, chunks, html: digest(await response.body()) };
}

async function controlledBoot(page, shell, theme, previous = false) {
  await page.bringToFront();
  const loaded = new Map();
  function capture(response) {
    if (response.request().resourceType() === "script")
      loaded.set(new URL(response.request().url()).pathname, response);
  }
  page.on("response", capture);
  try {
    const html = await page.goto("/");
    const controlled =
      html?.fromServiceWorker() &&
      (await page.evaluate(() => globalThis.navigator.serviceWorker.controller !== null));
    check(controlled, "desktop-worker-not-in-control");
    const chunks = await Promise.all(
      shell.paths.map(async (path) => {
        const response = loaded.get(path);
        check(response?.ok() && response.fromServiceWorker(), "desktop-no-worker-chunk");
        return digest(await response.body());
      }),
    );
    assertShell(shell, { controlled, html: digest(await html.body()), chunks });
    await page.locator("main.workspace").waitFor();
    await assertTheme(page, theme);
    if (previous) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Close Settings window", exact: true }).click();
    } else await navigateSettings(page);
  } finally {
    page.off("response", capture);
  }
}

async function checkCache(page) {
  const valid = await page.evaluate(async () => {
    const names = await globalThis.caches.keys();
    if (names.length !== 1 || !/^keiko-shell-v\d+$/u.test(names[0])) return false;
    const cache = await globalThis.caches.open(names[0]);
    const keys = await cache.keys();
    if (!keys.some((entry) => entry.url === globalThis.location.origin + "/")) return false;
    if (!keys.some((entry) => entry.url.includes("/_next/static/"))) return false;
    async function staticEntry(key) {
      const { origin, pathname } = new URL(key.url);
      const asset = await cache.match(key);
      if (
        key.method !== "GET" ||
        origin !== globalThis.location.origin ||
        asset?.status !== 200 ||
        asset.type !== "basic"
      )
        return false;
      if (
        pathname !== "/" &&
        !/^\/(?:_next\/static\/|fonts\/|favicon|icon-|apple-touch-icon)/u.test(pathname)
      )
        return false;
      return true;
    }
    for (const key of keys) if (!(await staticEntry(key))) return false;
    return true;
  });
  check(valid, "desktop-worker-cache");
}

async function interruptChunk(context, page, url) {
  let interrupted = false;
  await context.route(url, async (route) => {
    interrupted ||= route.request().serviceWorker() !== null;
    await route.abort("connectionreset");
  });
  try {
    const [failure] = await Promise.all([
      page.waitForEvent("requestfailed", (request) => request.url() === url),
      page.goto("/"),
    ]);
    check(interrupted && failure.failure() !== null, "desktop-no-worker-interruption");
  } finally {
    await context.unroute(url);
  }
}

async function inconsistentChunk(page, current, previous) {
  const target = current.paths.findIndex((path) => !previous.paths.includes(path));
  const source = previous.paths.findIndex(
    (path, index) =>
      !current.paths.includes(path) && previous.chunks[index] !== current.chunks[target],
  );
  check(target >= 0 && source >= 0, "desktop-identical-chunks");
  const swapped = await page.evaluate(
    async ({ target, source }) => {
      const [name] = await globalThis.caches.keys();
      const cache = await globalThis.caches.open(name);
      const old = await cache.match(source, { ignoreVary: true });
      if (!old || !(await cache.delete(target, { ignoreVary: true }))) return false;
      await cache.put(target, old);
      return true;
    },
    { target: current.paths[target], source: previous.paths[source] },
  );
  check(swapped, "desktop-no-previous-chunk");
  // Fetch through the active worker directly. The original tab can otherwise keep its
  // compiled script in memory across a same-page navigation, masking the corrupt cache.
  const [response, observed] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.request().url()).pathname === current.paths[target] &&
        response.request().resourceType() === "fetch",
    ),
    page.evaluate(async (paths) => {
      async function hash(path) {
        const response = await globalThis.fetch(path, { cache: "no-store" });
        if (!response.ok) return "";
        const bytes = await globalThis.crypto.subtle.digest(
          "SHA-256",
          await response.arrayBuffer(),
        );
        return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
      }
      return {
        controlled: globalThis.navigator.serviceWorker.controller !== null,
        html: await hash("/"),
        chunks: await Promise.all(paths.map(hash)),
      };
    }, current.paths),
  ]);
  check(
    response.fromServiceWorker() && observed.chunks[target] === previous.chunks[source],
    "desktop-worker-did-not-serve-stale-chunk",
  );
  await mustReject("desktop-stale-chunk", () => assertShell(current, observed));
}

export async function updateShell({ page, context, restart, baseURL }, { artifact, theme }) {
  const previous = await installedShell(page.request);
  await page.goto("/");
  await page.locator("main.workspace").waitFor();
  await page.waitForFunction(
    async () =>
      (await globalThis.navigator.serviceWorker.getRegistration())?.active?.state === "activated",
  );
  await controlledBoot(page, previous, theme, true);
  const updated = await context.newPage();
  await restart({ artifact, page: updated });
  const current = await installedShell(updated.request);
  const changed = current.paths.find((path) => !previous.paths.includes(path));
  check(current.html !== previous.html && changed, "desktop-identical-installations");
  await interruptChunk(context, updated, baseURL + changed);
  await controlledBoot(updated, current, theme);
  await controlledBoot(page, current, theme);
  await checkCache(updated);
  await inconsistentChunk(updated, current, previous);
}
