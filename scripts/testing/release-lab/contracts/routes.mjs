import { posix } from "node:path";
import { nativeFolderPlan, validateReleaseSelection } from "../qualification/dispatch.mjs";
import { dispatchSource } from "./dispatch-source.mjs";
import { proofPinMap, requireProofSource } from "./proof-dependencies.mjs";

const ROOT = "scripts/testing/release-lab/";
const FILES_FIXTURE_SOURCES = [
  "scripts/lib/workspace-storage-fixture.mjs",
  "packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.ts",
  "tests/e2e/support/chat-model-activation.ts",
];
const WORKBENCH_AGENT_SOURCES = [
  "chat/draft-evidence.mjs",
  "desktop/chat.mjs",
  "workbench/chaos.mjs",
  "workbench/repository.mjs",
  "models/mock-barrier.mjs",
];
const WORKBENCH_MODEL_SOURCES = [
  "chat/draft-evidence.mjs",
  "chat/session.mjs",
  "desktop/chat.mjs",
  "models/picker.mjs",
  "workbench/repository.mjs",
];
const SUPPORT_CLI_CASES = new Set([
  "analyzeAtLimit",
  "rejectOverLimit",
  "rejectBelowReportSize",
  "rejectIgnoredLowerCap",
  "verifyReportName",
  "rejectRawInput",
  "analyzeOrdinal",
  "rejectLocalOrdinal",
  "replayHistorical",
  "rejectFutureSchema",
  "verifyOffline",
  "rejectNetworkAttempt",
]);

const ARTIFACT_ROUTES = new Map([
  ["portable-release", { evidenceKind: "portable-release", ui: false, surface: "binary" }],
  [
    "native-portable-update",
    { evidenceKind: "native-portable-update", ui: true, surface: "binary" },
  ],
  ["published-standalone", { evidenceKind: "published-archives", ui: false, surface: "archive" }],
  [
    "published-npm-folders",
    { evidenceKind: "published-npm-archives", ui: false, surface: "archive" },
  ],
  ["native-folders", { evidenceKind: "native-folders", ui: true, surface: "binary" }],
  ["npm-closure", { evidenceKind: "installed-package-managers", ui: false, surface: "binary" }],
  [
    "desktop-platform-evidence",
    { evidenceKind: "published-platform-matrix", ui: false, surface: "archive" },
  ],
  [
    "checkout-gates",
    { evidenceKind: "hosted-and-local-native-tools", ui: false, surface: "binary" },
  ],
  ["npm-pr-resolver", { evidenceKind: "workflow-shell", ui: false, surface: "binary" }],
  [
    "npm-prerelease-updater",
    { evidenceKind: "installed-update-discovery", ui: false, surface: "binary" },
  ],
]);

const REPOSITORY_PROOF_SOURCES = new Map([
  [
    "npm-closure",
    [
      "scripts/installable-package-smoke.mjs",
      "scripts/lib/pinned-yarn.mjs",
      "scripts/registry-install-smoke.mjs",
      "scripts/stage-publish-package.mjs",
    ],
  ],
  ["published-npm-folders", ["scripts/publish-npm-folder-packages.mjs"]],
  [
    "npm-pr-resolver",
    [".github/workflows/npm-folder-qualify.yml", "scripts/resolve-npm-folder-version.mjs"],
  ],
  ["files-replay", ["packages/keiko-server/src/chat-scope-update-log.ts"]],
  ["files-same-fingerprint-replay", ["packages/keiko-server/src/chat-scope-update-log.ts"]],
  [
    "checkout-gates",
    [
      "scripts/check-activity-log.mjs",
      "scripts/provision-usearch.mjs",
      "scripts/smoke-portable-usearch.mjs",
      "scripts/smoke-portable-ripgrep.mjs",
      "packages/keiko-local-knowledge/src/retrieval/usearch-runtime-manifest.ts",
      "packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts",
    ],
  ],
]);

const DRIVER_PROOF_SOURCES = new Map([
  ["portable-release", ["folders/index.mjs", "folders/archives.mjs", "folders/comparison.mjs"]],
  ["limited-browser-export", ["desktop/chat.mjs"]],
  ["cold-workbench-restore", ["desktop/chat.mjs", "chat/draft-evidence.mjs"]],
  [
    "files-creation-admission",
    ["desktop/chat.mjs", "chat/draft-evidence.mjs", "files/fixture.mjs"],
  ],
  [
    "native-portable-update",
    ["folders/archives.mjs", "folders/comparison.mjs", "chat/draft-evidence.mjs"],
  ],
  [
    "native-folders",
    ["desktop/custody.mjs", "folders/index.mjs", "folders/archives.mjs", "folders/comparison.mjs"],
  ],
  ["published-standalone", ["folders/archives.mjs"]],
  ["published-npm-folders", ["workbench/evidence.mjs"]],
  ["desktop-platform-evidence", ["workbench/evidence.mjs"]],
  ["checkout-gates", ["publication/capture.mjs", "workbench/evidence.mjs"]],
  ["npm-pr-resolver", ["workbench/evidence.mjs"]],
  ["chat-retention", ["chat/retention-history.mjs", "chat/private-index.mjs"]],
  [
    "npm-prerelease-updater",
    [
      "folders/archives.mjs",
      "folders/comparison.mjs",
      "qualification/installed.mjs",
      "workbench/evidence.mjs",
    ],
  ],
  ["repository-dialog", ["chat/draft-evidence.mjs", "workbench/repository.mjs"]],
  ["workbench-model-state", WORKBENCH_MODEL_SOURCES],
  ["activated-model-admission", WORKBENCH_MODEL_SOURCES],
  ["workbench-model-selection", WORKBENCH_MODEL_SOURCES],
  [
    "workbench-model-refusal",
    [
      "chat/draft-evidence.mjs",
      "chat/session.mjs",
      "desktop/chat.mjs",
      "models/mock-barrier.mjs",
      "workbench/chaos.mjs",
      "workbench/repository.mjs",
    ],
  ],
  ["workbench-drafts", ["chat/draft-evidence.mjs", "desktop/chat.mjs", "workbench/repository.mjs"]],
  ["model-unverified", ["desktop/chat.mjs", "models/mock-barrier.mjs", "workbench/repository.mjs"]],
  ["gateway-first-activation", ["chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs"]],
  [
    "gateway-transport",
    ["chat/draft-evidence.mjs", "chat/grounded-evidence.mjs", "desktop/proof.mjs"],
  ],
  [
    "gateway-discovery",
    [
      "chat/draft-evidence.mjs",
      "chat/session.mjs",
      "desktop/chat.mjs",
      "models/mock-barrier.mjs",
      "models/transport.mjs",
      "workbench/repository.mjs",
    ],
  ],
  ["settings-tool-copy", ["desktop/chat.mjs", "models/mock-barrier.mjs"]],
  [
    "answer-clipboard",
    ["chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs", "models/mock-barrier.mjs"],
  ],
  [
    "speech-preparation",
    [
      "chat/attachments.mjs",
      "chat/draft-evidence.mjs",
      "chat/session.mjs",
      "desktop/chat.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "voice-model-refusal",
    [
      "chat/attachments.mjs",
      "chat/draft-evidence.mjs",
      "chat/session.mjs",
      "desktop/chat.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "pod-answer",
    ["chat/documents.mjs", "chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs"],
  ],
  ["browser-opener", ["desktop/custody.mjs", "chat/draft-evidence.mjs"]],
  [
    "context-overflow-notices",
    ["chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs", "models/mock-barrier.mjs"],
  ],
  [
    "grounded-logical-synthesis",
    ["chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs", "models/mock-barrier.mjs"],
  ],
  [
    "local-dictation",
    [
      "chat/draft-evidence.mjs",
      "chat/session.mjs",
      "desktop/custody.mjs",
      "desktop/offline.mjs",
      "desktop/support.mjs",
    ],
  ],
  ["chat-repository", ["chat/session.mjs", "desktop/chat.mjs", "workbench/repository.mjs"]],
  [
    "settings-wait",
    ["chat/draft-evidence.mjs", "chat/session.mjs", "desktop/chat.mjs", "models/mock-barrier.mjs"],
  ],
  [
    "workbench-deadlines",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "workbench/chaos.mjs",
      "workbench/repository.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  ["workbench-agent-selection", WORKBENCH_AGENT_SOURCES],
  ["workbench-custom-agent-selection", WORKBENCH_AGENT_SOURCES],
  [
    "workbench-mcp-wait",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "workbench/repository.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "workbench-start-wait",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "workbench/chaos.mjs",
      "workbench/repository.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  ["workbench-read-deadlines", ["chat/draft-evidence.mjs", "desktop/chat.mjs"]],
  [
    "files-intents",
    [
      "files/active-responses.mjs",
      "files/fixture.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "files-bind-admission",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "files/active-responses.mjs",
      "files/fixture.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "files-failed-edge-navigation",
    ["chat/draft-evidence.mjs", "files/evidence.mjs", "files/fixture.mjs"],
  ],
  [
    "files-replay",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "files/fixture.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "files-same-fingerprint-replay",
    [
      "chat/draft-evidence.mjs",
      "desktop/chat.mjs",
      "files/fixture.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  ["files-navigation", ["files/fixture.mjs", "files/evidence.mjs"]],
  [
    "files-scope-notices",
    [
      "chat/draft-evidence.mjs",
      "files/fixture.mjs",
      "files/evidence.mjs",
      "models/mock-barrier.mjs",
    ],
  ],
  [
    "files-folder-selection",
    ["files/fixture.mjs", "files/evidence.mjs", "workbench/repository.mjs", "desktop/chat.mjs"],
  ],
  [
    "files-folders",
    ["files/fixture.mjs", "files/evidence.mjs", "workbench/repository.mjs", "desktop/chat.mjs"],
  ],
]);

// These are the reviewed targets of the dispatcher, not a second registry of runnable cases.
// Check the production listing and pin the code from the CLI through the last indirect call.
// Adding a new target requires reviewing the actual driver, including its nested dispatch.
const TARGETS = proofPinMap("installedRoutes");

const NATIVE_TARGETS = proofPinMap("nativeRoutes");
const RUNNER_WRAPPERS = new Map([
  ["desktop", ["desktop/index.mjs", "run"]],
  ["editor", ["editor/index.mjs", "run"]],
  ["portable-release", ["folders/index.mjs", "runPortableUnsigned"]],
]);

const NATIVE_PROOFS = new Map([
  ["LAB-0141", ["proveStandaloneNativeStart", "rejectStandaloneNativeBoundary"]],
  ["LAB-0113", ["proveNpmFirstStart", "rejectNpmInstallLifecycle", "rejectNpmCorruptInstall"]],
]);

function archiveRoute(reference, plan, surface) {
  if (plan.ui !== false || plan.evidenceKind !== "archive-contents")
    throw new Error("missing archive evidence driver");
  if (!["archive", "support"].includes(surface))
    throw new Error("archive contents cannot demonstrate executable behavior");
  const allowed =
    plan.id === "LAB-0141"
      ? ["standalonePayload", "changedFile"]
      : ["prunedRuntime", "installationLock", "corruptDownload", "changedFile"];
  if (!allowed.includes(reference.title))
    throw new Error(`unreachable folder check for ${plan.id}`);
}

function requireDriver(reference, plan, driver, surface) {
  if (plan.driver !== driver) throw new Error(`changed installed driver for ${reference.labId}`);
  if (driver === "folders") return archiveRoute(reference, plan, surface);
  const artifact = ARTIFACT_ROUTES.get(driver);
  if (artifact) return requireArtifactRoute(reference, plan, surface, artifact);
  if (!plan.ui) throw new Error("expected an installed driver");
  if (surface === "support") return;
  const nativeCli = plan.id === "LAB-0150" && SUPPORT_CLI_CASES.has(reference.title);
  const actual = nativeCli ? "binary" : "browser";
  if (surface !== actual) throw new Error(`expected ${actual} evidence for ${reference.labId}`);
}

function requireArtifactRoute(reference, plan, surface, artifact) {
  if (
    plan.ui !== artifact.ui ||
    plan.evidenceKind !== artifact.evidenceKind ||
    !["support", artifact.surface].includes(surface)
  )
    throw new Error("expected " + artifact.evidenceKind + " evidence");
  if (plan.driver === "native-folders" && !NATIVE_PROOFS.get(plan.id)?.includes(reference.title))
    throw new Error(`unreachable native folder proof for ${plan.id}`);
}

function requireDriverSources(plan, file) {
  const { driver, ui } = plan;
  const dependencies = DRIVER_PROOF_SOURCES.get(driver) ?? [];
  for (const path of dependencies) requireProofSource(ROOT + path, file);
  for (const path of REPOSITORY_PROOF_SOURCES.get(driver) ?? []) requireProofSource(path, file);
  if (
    dependencies.some((path) => ["files/fixture.mjs", "files/active-responses.mjs"].includes(path))
  )
    for (const path of FILES_FIXTURE_SOURCES) requireProofSource(path, file);
  if (ui && !["native-folders", "native-portable-update"].includes(driver))
    requireBrowserSources(plan, file);
}

function requireBrowserSources({ id, driver, model }, file) {
  requireProofSource(ROOT + "desktop/installed-desktop.mjs", file);
  if (model === "local-profile" || id === "LAB-0046")
    requireProofSource(ROOT + "chat/session.mjs", file);
  if (model === "local-profile") requireProofSource(ROOT + "models/observed-model.mjs", file);
  if (driver === "chat-retention") {
    requireProofSource(ROOT + "models/observed-model.mjs", file);
    requireProofSource(ROOT + "chat/history.mjs", file);
  }
  if (driver === "editor")
    file(
      ROOT + "editor/index.mjs",
      "022f0a63faf21b99448a33ff14d281126af424a3d8509ebaf96d72750fe2c9b1",
    );
  if (driver === "desktop")
    file(
      ROOT + "desktop/index.mjs",
      "44018967ce41d6ee37db2eac605f0533b1ed4890f75f3aa63ec24139b05ce8f1",
    );
}

function requireModuleBinding(catalog, plan, modulePath, name) {
  const { id, driver } = plan;
  if (!Object.hasOwn(catalog.drivers, driver)) return;
  const binding = catalog.drivers[driver];
  const [runnerPath, runnerEntry] = RUNNER_WRAPPERS.get(driver) ?? [modulePath, name];
  if (
    posix.normalize(posix.join("qualification", binding.source)) !== runnerPath ||
    binding.entry !== runnerEntry
  )
    throw new Error(`wrong executable binding for ${id}`);
}

function resolveRoute({ labId, entry }, catalog) {
  const native = entry === "runNativeFolders";
  if (!native) validateReleaseSelection([labId]);
  const matching = native
    ? [nativeFolderPlan(labId)].filter(Boolean)
    : catalog.cases.filter((plan) => plan.id === labId);
  const target = (native ? NATIVE_TARGETS : TARGETS).get(labId);
  if (!target || matching.length !== 1)
    throw new Error(`unregistered or ambiguous installed lab case for ${entry}`);
  const [plan] = matching;
  return { plan, target };
}

export function requireRoute(reference, file, surface, catalog) {
  const { labId, entry, entryPath, path } = reference;
  const { plan, target } = resolveRoute(reference, catalog);
  const [driver, modulePath, name, pin] = target;
  requireDriver(reference, plan, driver, surface);
  if ((entryPath ?? path) !== ROOT + modulePath || entry !== name)
    throw new Error(`wrong installed entry for ${labId} — expected ${modulePath}#${name}`);
  requireModuleBinding(catalog, plan, modulePath, name);
  file(ROOT + "qualify.mjs", "a07ccbbc8f88c7f12793eaee120af00661b8c6110008853165c311c1f3d379ee");
  file(ROOT + "qualification/dispatch.mjs", pin, (tree) =>
    dispatchSource(tree, labId, driver, catalog),
  );
  requireDriverSources(plan, file);
  return [plan.model, plan.negativeModel].filter(
    (model) => typeof model === "string" && model.startsWith("mock-"),
  );
}
