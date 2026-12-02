import { scopeForSample } from "./journey.mjs";
import { runLabCommand, runReadReceipt } from "./lab-cli.mjs";
import { labFailure, requireLab } from "./lab-session.mjs";
import { qualificationCases, verifyHiddenContent } from "./qualification-cases.mjs";

const OPERATION = "github-lab-read-qualification";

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
      const passed = cases.every((entry) => entry.state !== "failed") && large.passed;
      return { cases, large, hiddenContent, outsideRequests: 0, passed };
    },
    () => {
      dispatches += 1;
    },
  );
}

await runLabCommand(import.meta.url, OPERATION, (args) =>
  runReadReceipt(args, {
    operation: OPERATION,
    evidenceFile: "read-qualification.evidence.json",
    usage: "usage-qualify-private-directory",
    run: qualify,
  }),
);
