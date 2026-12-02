import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { scopeForSample } from "./journey.mjs";
import { labFailure, loadLabAuthorSession, loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { qualificationCases, verifyHiddenContent } from "./qualification-cases.mjs";
import { withResourceGuard } from "./resources.mjs";

async function qualifyCase(invoke, scenario) {
  try {
    const result = await invoke(scenario.operation, scenario.args);
    requireLab(
      result?.outcome === "succeeded" && Array.isArray(result.items),
      "qualification-tool-refused",
    );
    await scenario.verify(result);
    return {
      tool: scenario.operation,
      state: result.items.length > 0 ? "verified" : "empty-control",
      itemCount: result.items.length,
    };
  } catch (error) {
    return { tool: scenario.operation, state: "failed", reason: labFailure(error) };
  }
}

async function checkFilePage(access, invoke, route, number, page) {
  const product = await invoke("github.pull-request-files", { number, page });
  const independent = await access.reader(`${route}/files?per_page=20&page=${page}`);
  const productPaths = product.items?.map((row) => row.path);
  const independentPaths = independent.value?.map((row) => row.filename);
  requireLab(
    productPaths?.every((path) => typeof path === "string" && path.length > 0),
    "qualification-file-identities-trimmed",
  );
  requireLab(
    product.truncated === true &&
      product.nextPage === page + 1 &&
      productPaths?.length === 20 &&
      JSON.stringify(productPaths) === JSON.stringify(independentPaths),
    "qualification-paged-files-mismatch",
  );
  return productPaths.length;
}

async function nativeDiffRefusal(access, invoke) {
  const number = access.generation.pulls.large.number;
  const route = `/repos/${access.repository.full_name}/pulls/${number}`;
  const native = await access.reader(route, { media: "diff", statusOnly: true });
  const result = await invoke("github.pull-request-diff", { number });
  requireLab(
    [406, 422].includes(native.status) &&
      result?.nativeRefused === true &&
      result.reason === "github-diff-unavailable",
    "qualification-native-diff-refusal-mismatch",
  );
  const filePageCounts = [];
  for (const page of [1, 2, 3]) {
    filePageCounts.push(await checkFilePage(access, invoke, route, number, page));
  }
  return { nativeStatus: native.status, filePageCounts };
}

async function qualify(session, signal, draft) {
  const access = await scopeForSample(session, signal, draft);
  const { withProductProvider } = await import("./product-read.mjs");
  let dispatches = 0;
  return withProductProvider(
    access,
    signal,
    async (invoke) => {
      const cases = [];
      for (const scenario of qualificationCases(access))
        cases.push(await qualifyCase(invoke, scenario));
      const prior = dispatches;
      const outside = await invoke("github.pull-request", {
        number: 1,
        repository: "synthetic/outside",
      });
      requireLab(
        outside?.reason === "repository-outside-scope" && dispatches === prior,
        "qualification-outside-request-dispatched",
      );
      const hiddenContent = await verifyHiddenContent(access, invoke);
      let large;
      try {
        large = { passed: true, ...(await nativeDiffRefusal(access, invoke)) };
      } catch (error) {
        large = { passed: false, reason: labFailure(error) };
      }
      return { cases, large, hiddenContent, outsideRequests: 0 };
    },
    () => {
      dispatches += 1;
    },
  );
}

async function main(args) {
  const [directory, mode] = args;
  requireLab(
    directory !== undefined &&
      (args.length === 1 || (args.length === 2 && mode === "--author-seed")),
    "usage-qualify-private-directory",
  );
  const draft = mode === "--author-seed";
  const session = draft ? loadLabAuthorSession(directory) : loadLabSession(directory);
  return withLabLock(session.directory, async () => {
    const data = await withResourceGuard((signal) => qualify(session, signal, draft));
    const passed = data.cases.every((entry) => entry.state !== "failed") && data.large.passed;
    const result = {
      operation: "github-lab-read-qualification",
      passed,
      preflightComplete: !draft,
      ...data,
    };
    privateJson(join(session.directory, "read-qualification.evidence.json"), result);
    return result;
  });
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).then(
    (result) => {
      console.log(JSON.stringify(result));
      if (!result.passed) process.exitCode = 1;
    },
    (error) => {
      console.log(
        JSON.stringify({
          operation: "github-lab-read-qualification",
          passed: false,
          reason: labFailure(error),
        }),
      );
      process.exitCode = 1;
    },
  );
}
