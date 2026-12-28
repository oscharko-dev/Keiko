#!/usr/bin/env node
// RB-6 release gate (GEN-OBS-DIAGNOSTICS-901, CORRELATION-103/402/601) — Server error observability.
//
// Drives the REAL built artifacts (packages/*/dist) across a STRATIFIED SAMPLE of >=10 distinct
// emitServerDiagnostic / structural-log-port call sites, one per package/lane this epic touched:
//
//   1. server.top-level-catch          — keiko-server, the request-entry catch (unchanged, full HTTP
//                                         round trip: opaque 500, header echo, no-leak, UI-id honoured)
//   2. sink.terminal-event-tee         — keiko-server, the harness/workflow terminal-event tee (sink.ts)
//   3. memory-handlers.handleGetMemory — keiko-server, a memory-handlers route catch
//   4. memory-handlers.handleListMemories — keiko-server, a second, differently-shaped memory-handlers catch
//   5. memory-handlers.handlePinMemory — keiko-server, a third memory-handlers catch
//   6. voice-realtime.negotiation-failure — keiko-server, the voice control-plane negotiation failure
//   7. memory-maintenance-handlers.resolveMemoryRetentionPolicy — keiko-server, an env-driven catch
//   8. memory-maintenance-handlers.resolveMaintenanceAutonomyMode — keiko-server, a store-driven catch
//   9. memory-consolidation.log-port.sink-failed — keiko-memory-consolidation's own structural log port
//  10. memory-consolidation.summary-fallback — keiko-memory-consolidation's runConsolidation fallback path
//  11. security.macos-keychain.fallback — keiko-security's own structural log port
//  12. quality-intelligence.capsule-store-open — keiko-server, the QI capsule resolver's store-open
//                                         catch, which swallowed the failure before #3532
//
// Before this widening the gate forced exactly ONE synchronous throw through the top-level server.ts
// catch and asserted against exactly one produced record — real coverage of the other ~100
// emitServerDiagnostic/structural-log-port call sites across the repo was zero. Each site below is
// exercised by calling the REAL production function (imported from its built dist, or its public
// package export) with a fault injected at the narrowest possible seam, then asserting the SHAPE of
// the diagnostic/log record it produces (operation/op, category/source, errorClass, and any
// site-specific fields) — not merely that "some emit call happened".
//
// It goes RED against the pre-RB-6 defect (site 1: a bare `.catch(() => { ... })` that discards the
// error and emits an id-less 500) and against a bare `catch {}`/dropped-diagnostic regression at any
// of sites 2-11 (each fails closed with `records.length !== 1` or a shape mismatch, never a silent
// pass). This is the standalone, workflow-wired counterpart to the in-suite regression tests
// (server.test.ts / chat-stream-handlers.test.ts / memory-handlers.test.ts / voice-realtime.test.ts /
// sink.test.ts / consolidate.test.ts / log-port.test.ts, one per site above).

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { startedDirectly } from "./lib/started-directly.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(here, "../packages/keiko-server/dist/index.js");

const SECRET_MARKER = "gate-secret-DO-NOT-LEAK";
const ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const HOST = "127.0.0.1";
const REPO_ROOT = resolve(here, "..");

export const SERVER_TOP_LEVEL_SITE_ID = "server.top-level-catch";
export const MIN_STRATIFIED_SITES = 10;

function fail(message) {
  console.error(`check:error-observability FAIL — ${message}`);
  process.exit(1);
}

// Throws (never exits the process) so both `main()`'s CLI failure path and a vitest assertion can
// use the same shape checks — `fail()` is reserved for `main()`'s own top-level orchestration.
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function propertyNameText(name) {
  return ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
    ? name.text
    : name.getText();
}

function isClassMember(node) {
  return (
    (ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isPropertyDeclaration(node)) &&
    ts.isClassLike(node.parent)
  );
}

// Class members get their own owner, `Class.member`, so two catches in different methods of one
// class never share a key: the legacy register counts findings per owner, and a shared key would
// let a new silent catch in one method hide behind a fixed one in another.
function classMemberName(member) {
  const className = member.parent.name?.text ?? "<class>";
  if (ts.isConstructorDeclaration(member)) return `${className}.constructor`;
  const memberName = propertyNameText(member.name);
  if (ts.isGetAccessorDeclaration(member)) return `${className}.get ${memberName}`;
  if (ts.isSetAccessorDeclaration(member)) return `${className}.set ${memberName}`;
  return `${className}.${memberName}`;
}

function functionOwnerName(node) {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) return node.name.text;
  if (isClassMember(node) && !ts.isPropertyDeclaration(node)) return classMemberName(node);
  if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return undefined;
  const holder = node.parent;
  if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text;
  return isClassMember(holder) ? classMemberName(holder) : undefined;
}

function catchFunctionName(node) {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    const owner = functionOwnerName(current);
    if (owner !== undefined) return owner;
  }
  return "<anonymous>";
}

// Exact, reviewed clean-up boundaries only. A naming convention is not authority to discard a
// failure: every exception must identify one source file and one function, with its reason. The list
// is data beside the gate, sorted by path and owner; additions are review-visible and cannot
// accidentally exempt a same-named catch elsewhere.
const EXEMPTIONS_PATH = "scripts/check-error-observability-exemptions.json";

/** One reviewed reason per `path:owner`; a duplicate, a missing reason or a foreign field fails the gate. */
export function parseFailurePathExemptions(text) {
  const exemptions = new Map();
  for (const entry of JSON.parse(text)) {
    const { path, owner, reason, ...rest } = entry;
    const key = `${path}:${owner}`;
    const complete = [path, owner, reason].every(
      (value) => typeof value === "string" && value.trim() !== "",
    );
    if (!complete || Object.keys(rest).length > 0 || exemptions.has(key))
      throw new Error(`${EXEMPTIONS_PATH}: invalid or duplicate entry ${key}`);
    exemptions.set(key, reason);
  }
  return exemptions;
}

const REVIEWED_FAILURE_PATH_EXEMPTIONS = parseFailurePathExemptions(
  readFileSync(resolve(REPO_ROOT, EXEMPTIONS_PATH), "utf8"),
);

REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
  "packages/keiko-server/src/repository-relay/npmConfigText.ts:unquoted",
  "Pure syntax rule of npm's own configuration format: a quoted value that is not JSON is kept as the text it is, which is what npm does. Nothing failed, so there is nothing to report, and the value (it can be a credential) must never reach a diagnostic (#4885).",
);
REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
  "packages/keiko-tools/src/container-engines.ts:podmanAnswer",
  "The question whether the installed Podman answers has three closed answers; a question that throws is the answer `refused` or, on its time limit, `unanswered`. The server records every asked engine with its answer as engineState on the registered container-engine line of the check's correlation id. The engine counts as not present, so the check takes the next allowed way or is refused; it never runs unconfined (#4885).",
);
REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
  "packages/keiko-verification/src/npmTrust.ts:extraCertificates",
  "Node itself warns and carries on without an unreadable NODE_EXTRA_CA_CERTS file, and npm does the same. The file adds no trust, so a connection that needs it ends in the closed refusal registry-certificate-invalid, which the dependency line of the check records with the certificate error's code (#4885).",
);

function isReviewedFailurePath(path, owner) {
  return REVIEWED_FAILURE_PATH_EXEMPTIONS.has(`${path}:${owner}`);
}

function hasRawConsoleCall(node) {
  let found = false;
  const visit = (child) => {
    if (
      ts.isCallExpression(child) &&
      ts.isPropertyAccessExpression(child.expression) &&
      ts.isIdentifier(child.expression.expression) &&
      child.expression.expression.text === "console"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node.block);
  return found;
}

const EVIDENCE_METHOD_NAMES = new Set(["emit", "error", "info", "record", "warn", "write"]);

function evidenceReceiverName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function isEvidenceCall(node) {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    return (
      name === "activityLogEvent" ||
      name === "writeStderrNotice" ||
      /^(?:emit|log|record|report)[A-Z_]/u.test(name)
    );
  }
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.text;
  const receiver = evidenceReceiverName(node.expression.expression);
  return (
    receiver !== undefined &&
    EVIDENCE_METHOD_NAMES.has(method) &&
    /(?:^(?:log|logger|sink|diagnostic|diagnostics)$|(?:Log|Logger|Sink|Diagnostic|Diagnostics)$)/u.test(
      receiver,
    )
  );
}

function caughtErrorName(node) {
  const name = node.variableDeclaration?.name;
  return name !== undefined && ts.isIdentifier(name) ? name.text : undefined;
}

function receivesCaughtError(call, node) {
  return (
    call.arguments.length === 1 &&
    ts.isIdentifier(call.arguments[0]) &&
    call.arguments[0].text === caughtErrorName(node)
  );
}

function referenceArgument(type, name) {
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  return type.typeName.text === name && type.typeArguments?.length === 1
    ? type.typeArguments[0]
    : undefined;
}

function indexedType(type, index) {
  if (!ts.isIndexedAccessTypeNode(type) || !ts.isLiteralTypeNode(type.indexType)) return undefined;
  const literal = type.indexType.literal;
  return ts.isNumericLiteral(literal) && literal.text === index ? type.objectType : undefined;
}

function isPromiseRejectType(type) {
  if (type === undefined) return false;
  const parameters = indexedType(type, "1");
  if (parameters === undefined) return false;
  const constructor = referenceArgument(parameters, "Parameters");
  if (constructor === undefined) return false;
  const constructorParameters = indexedType(constructor, "0");
  if (constructorParameters === undefined) return false;
  const promise = referenceArgument(constructorParameters, "ConstructorParameters");
  return (
    promise !== undefined &&
    ts.isTypeReferenceNode(promise) &&
    ts.isIdentifier(promise.typeName) &&
    promise.typeName.text === "PromiseConstructor"
  );
}

function promiseRejectParameter(call) {
  let owner = call.parent;
  while (owner !== undefined) {
    if (ts.isFunctionLike(owner)) {
      const parameter = owner.parameters.find(
        (entry) => ts.isIdentifier(entry.name) && entry.name.text === call.expression.text,
      );
      // Stop at the closest binding: a shadowed callback is not the Promise's rejection port.
      if (parameter !== undefined) return isPromiseRejectType(parameter.type);
    }
    owner = owner.parent;
  }
  return false;
}

function isPromiseFailurePropagation(call, node) {
  return (
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    receivesCaughtError(call, node) &&
    promiseRejectParameter(call)
  );
}

function namedCall(expression, name, argument) {
  return (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === name &&
    expression.arguments.length === 1 &&
    ts.isIdentifier(expression.arguments[0]) &&
    expression.arguments[0].text === argument
  );
}

function boundedFailureKind(expression, argument) {
  if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return false;
  if (expression.expression.text !== "activityLogErrorKindOr") return false;
  const [classified, fallback] = expression.arguments;
  return (
    classified !== undefined &&
    namedCall(classified, "errorKindOf", argument) &&
    fallback !== undefined &&
    ts.isStringLiteral(fallback) &&
    fallback.text === "internal" &&
    expression.arguments.length === 2
  );
}

function boundedReasonGuard(expression, argument) {
  return (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
    ts.isIdentifier(expression.left) &&
    expression.left.text === argument &&
    ts.isIdentifier(expression.right) &&
    expression.right.text === "SupportReportError"
  );
}

function boundedFailureReason(expression, argument) {
  if (!ts.isConditionalExpression(expression)) return false;
  if (!boundedReasonGuard(expression.condition, argument)) return false;
  const reason = expression.whenTrue;
  return (
    ts.isPropertyAccessExpression(reason) &&
    ts.isIdentifier(reason.expression) &&
    reason.expression.text === argument &&
    reason.name.text === "reason" &&
    ts.isStringLiteral(expression.whenFalse) &&
    expression.whenFalse.text === "unavailable"
  );
}

function boundedFailureField(property, argument) {
  const value = property.initializer;
  switch (property.name.text) {
    case "ok":
      return value.kind === ts.SyntaxKind.FalseKeyword;
    case "reason":
      return boundedFailureReason(value, argument);
    case "failureKind":
      return boundedFailureKind(value, argument);
    case "frames":
      return namedCall(value, "keikoStackFrames", argument);
    case "causeChain":
      return namedCall(value, "causeChain", argument);
    default:
      return false;
  }
}

function unknownFailureArgument(factory) {
  if (factory.parameters.length !== 1) return undefined;
  const parameter = factory.parameters[0];
  return ts.isIdentifier(parameter.name) && parameter.type?.kind === ts.SyntaxKind.UnknownKeyword
    ? parameter.name.text
    : undefined;
}

function importedTransportSymbol(source, symbol, module) {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      return false;
    if (statement.moduleSpecifier.text !== module) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (entry) => entry.name.text === symbol && entry.propertyName === undefined,
      )
    );
  });
}

function boundedWorkerImports(source) {
  return (
    importedTransportSymbol(source, "parentPort", "node:worker_threads") &&
    importedTransportSymbol(
      source,
      "SupportReportError",
      "@oscharko-dev/keiko-activity-log/reader",
    ) &&
    ["errorKindOf", "keikoStackFrames", "causeChain"].every((symbol) =>
      importedTransportSymbol(source, symbol, "@oscharko-dev/keiko-activity-log"),
    ) &&
    importedTransportSymbol(
      source,
      "activityLogErrorKindOr",
      "@oscharko-dev/keiko-contracts/runtime/observability",
    )
  );
}

function hasWorkerFailureReturnType(factory) {
  return (
    factory.type !== undefined &&
    ts.isTypeReferenceNode(factory.type) &&
    ts.isIdentifier(factory.type.typeName) &&
    factory.type.typeName.text === "SupportReportWorkerFailure"
  );
}

function typedWorkerFailureObject(factory) {
  if (!hasWorkerFailureReturnType(factory)) return undefined;
  const statements = factory.body?.statements;
  if (statements?.length !== 1 || !ts.isReturnStatement(statements[0])) return undefined;
  const expression = statements[0].expression;
  return expression !== undefined && ts.isObjectLiteralExpression(expression)
    ? expression
    : undefined;
}

function typedWorkerFailureReturn(factory) {
  const expression = typedWorkerFailureObject(factory);
  const argument = unknownFailureArgument(factory);
  if (expression === undefined || argument === undefined) return false;
  const expected = new Set(["ok", "reason", "failureKind", "frames", "causeChain"]);
  if (expression.properties.length !== expected.size) return false;
  return expression.properties.every(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      expected.delete(property.name.text) &&
      boundedFailureField(property, argument),
  );
}

function workerFailureSerializer(call, node) {
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
  if (!receivesCaughtError(call, node)) return false;
  const factory = node
    .getSourceFile()
    .statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === call.expression.text,
    );
  return (
    factory !== undefined &&
    boundedWorkerImports(node.getSourceFile()) &&
    typedWorkerFailureReturn(factory)
  );
}

function isWorkerFailurePropagation(call, node) {
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  if (call.expression.name.text !== "postMessage" || call.arguments.length !== 1) return false;
  const receiver = call.expression.expression;
  // The imported worker parent port transports to the main route; arbitrary message sinks do not.
  if (!ts.isIdentifier(receiver) || receiver.text !== "parentPort") return false;
  return workerFailureSerializer(call.arguments[0], node);
}

function hasEvidenceOrPropagation(node) {
  let found = false;
  const visit = (child) => {
    if (
      ts.isThrowStatement(child) ||
      isEvidenceCall(child) ||
      isPromiseFailurePropagation(child, node) ||
      isWorkerFailurePropagation(child, node)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node.block);
  return found;
}

function failurePathFinding(sourceFile, node, path) {
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const owner = catchFunctionName(node);
  if (hasRawConsoleCall(node)) return { path, line, owner, kind: "raw-console-catch" };
  if (!hasEvidenceOrPropagation(node) && !isReviewedFailurePath(path, owner)) {
    return { path, line, owner, kind: "unregistered-catch" };
  }
  return undefined;
}

export function unregisteredFailurePathViolations(source, path = "fixture.ts") {
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  const visit = (node) => {
    if (ts.isCatchClause(node)) {
      const finding = failurePathFinding(sourceFile, node, path);
      if (finding !== undefined) findings.push(finding);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

// ─── The legacy failure-path register (#3540) ───────────────────────────────────────────────────
//
// The catch-clause rule runs over EVERY production TypeScript file under packages/ on every run; no
// base ref and no diff decides what is checked. Failure paths that predate this full-tree rule are
// listed per file, enclosing owner and kind in a committed register that may only shrink: a finding
// beyond its register count fails the gate wherever it is, and a register entry the tree no longer
// has fails it too, until `--prune-register` lowers the entry. Nothing adds to the register; a new
// failure path is fixed, or reviewed into check-error-observability-exemptions.json with its reason.

export const FAILURE_PATH_REGISTER_PATH = "docs/observability/legacy-failure-path-register.json";
const FAILURE_PATH_KINDS = new Set(["unregistered-catch", "raw-console-catch"]);
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", "out", "__tests__"]);

function isProductionTypeScript(path) {
  return path.endsWith(".ts") && !path.endsWith(".d.ts") && !path.endsWith(".test.ts");
}

function collectTypeScript(repoRoot, relative, out) {
  for (const entry of readdirSync(resolve(repoRoot, relative), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const path = `${relative}/${entry.name}`;
    if (entry.isDirectory()) collectTypeScript(repoRoot, path, out);
    else if (entry.isFile() && isProductionTypeScript(path)) out.push(path);
  }
}

// Code-unit order: the same on every host and locale, which `localeCompare` is not.
function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// Every production TypeScript file on disk, tracked or not, in code-unit order.
export function productionTypeScriptFiles(repoRoot = REPO_ROOT) {
  const out = [];
  collectTypeScript(repoRoot, "packages", out);
  return out.toSorted(compareCodeUnits);
}

export function scanFailurePaths(repoRoot = REPO_ROOT) {
  return productionTypeScriptFiles(repoRoot).flatMap((path) =>
    unregisteredFailurePathViolations(readFileSync(resolve(repoRoot, path), "utf8"), path),
  );
}

function failurePathKey(entry) {
  return `${entry.path}\u0000${entry.owner}\u0000${entry.kind}`;
}

function validRegisterEntry(entry) {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.path === "string" &&
    entry.path.startsWith("packages/") &&
    typeof entry.owner === "string" &&
    FAILURE_PATH_KINDS.has(entry.kind) &&
    Number.isSafeInteger(entry.count) &&
    entry.count > 0 &&
    Object.keys(entry).length === 4
  );
}

// Fails closed on any shape but the exact one `--prune-register` writes: sorted, unique, positive.
export function parseFailurePathRegister(text) {
  const parsed = JSON.parse(text);
  const entries = parsed?.entries;
  const valid =
    parsed?.schemaVersion === 1 &&
    Object.keys(parsed).length === 2 &&
    Array.isArray(entries) &&
    entries.every(validRegisterEntry) &&
    entries.every(
      (entry, index) => index === 0 || failurePathKey(entries[index - 1]) < failurePathKey(entry),
    );
  if (!valid) throw new Error("error-observability-register-invalid");
  return entries;
}

export function serializeFailurePathRegister(entries) {
  return `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`;
}

// Findings the register does not cover, and register entries the tree no longer holds in full.
export function failurePathRegisterDiff(findings, entries) {
  const found = Map.groupBy(findings, failurePathKey);
  const registered = new Map(entries.map((entry) => [failurePathKey(entry), entry.count]));
  const unregistered = [...found].flatMap(([key, sites]) =>
    sites.length > (registered.get(key) ?? 0) ? sites : [],
  );
  const stale = entries.filter(
    (entry) => (found.get(failurePathKey(entry))?.length ?? 0) < entry.count,
  );
  return { unregistered, stale };
}

// Lowers every entry to what the tree still holds and drops the ones it no longer has. It never
// raises a count or adds an entry, so pruning cannot register a new failure path.
export function prunedFailurePathRegister(findings, entries) {
  const found = Map.groupBy(findings, failurePathKey);
  return entries.flatMap((entry) => {
    const count = Math.min(entry.count, found.get(failurePathKey(entry))?.length ?? 0);
    return count > 0 ? [{ ...entry, count }] : [];
  });
}

function readFailurePathRegister(repoRoot) {
  return parseFailurePathRegister(
    readFileSync(resolve(repoRoot, FAILURE_PATH_REGISTER_PATH), "utf8"),
  );
}

export function failurePathRegisterViolations(repoRoot = REPO_ROOT) {
  const { unregistered, stale } = failurePathRegisterDiff(
    scanFailurePaths(repoRoot),
    readFailurePathRegister(repoRoot),
  );
  return [
    ...unregistered,
    ...stale.map((entry) => ({ ...entry, line: 0, kind: "stale-register-entry" })),
  ];
}

export function pruneFailurePathRegister(repoRoot = REPO_ROOT) {
  const entries = readFailurePathRegister(repoRoot);
  const pruned = prunedFailurePathRegister(scanFailurePaths(repoRoot), entries);
  writeFileSync(
    resolve(repoRoot, FAILURE_PATH_REGISTER_PATH),
    serializeFailurePathRegister(pruned),
  );
  return { before: entries.length, after: pruned.length };
}

function distPath(pkg, file) {
  return resolve(here, "..", "packages", pkg, "dist", file);
}

function moduleUrl(path) {
  return pathToFileURL(path).href;
}

function rawGet(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      { host: HOST, port, path, method: "GET", headers: { host: `${HOST}:${port}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function loadServerModule() {
  let mod;
  try {
    mod = await import(moduleUrl(serverEntry));
  } catch (error) {
    fail(
      `could not import built server at ${serverEntry} — run \`npm run build\` first (${String(error)})`,
    );
  }
  const required = [
    "createUiServer",
    "buildRedactor",
    "createInMemoryUiStore",
    "createRunRegistry",
    "buildCspHeader",
  ];
  for (const name of required) {
    if (typeof mod[name] !== "function") fail(`built server does not export ${name}`);
  }
  return mod;
}

function throwingDeps(mod, records) {
  const store = mod.createInMemoryUiStore();
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: mod.buildRedactor({}),
    diagnostics: { record: (r) => records.push(r) },
    registry: mod.createRunRegistry(),
    modelPortFactory: () => undefined,
    store: {
      ...store,
      listProjects: () => {
        throw Object.assign(new Error(SECRET_MARKER), {
          code: "OBSERVABILITY_GATE_FAILURE",
          requestId: "observability-gateway-request-7",
          partialUsage: { promptTokens: 13, completionTokens: 5 },
        });
      },
    },
  };
}

async function pairedBrowserFixture() {
  const builtSession = (name) =>
    import(moduleUrl(distPath("keiko-server", `coding-app-session/${name}.js`)));
  const [
    { createSessionRegistry },
    { createCodingAppSessionChannel },
    { APP_SESSION_COOKIE_NAME },
  ] = await Promise.all([
    builtSession("sessionRegistry"),
    builtSession("sessionChannel"),
    builtSession("sessionCookie"),
  ]);
  const registry = createSessionRegistry();
  const { cookieToken } = registry.mint("observability-gate");
  return {
    channel: createCodingAppSessionChannel({ registry }),
    cookie: `${APP_SESSION_COOKIE_NAME}=${cookieToken}`,
  };
}

// Two-phase bind so the Host/Origin allow-check validates against the real listening port.
async function startServer(mod, records) {
  const browser = await pairedBrowserFixture();
  const probe = mod.createUiServer({ staticRoot: here, csp: mod.buildCspHeader([]), port: 0 });
  const port = await new Promise((res) => {
    probe.listen(0, HOST, () => res(probe.address().port));
  });
  await new Promise((res) => probe.close(res));
  const server = mod.createUiServer({
    staticRoot: here,
    csp: mod.buildCspHeader([]),
    port,
    handlerDeps: { ...throwingDeps(mod, records), codingAppSessionChannel: browser.channel },
  });
  await new Promise((res) => server.listen(port, HOST, res));
  return { server, port, cookie: browser.cookie };
}

function parse500Body(res) {
  if (res.status !== 500) fail(`expected 500 on handler throw, got ${res.status}`);
  try {
    return JSON.parse(res.body);
  } catch {
    return fail(`500 body is not JSON: ${res.body.slice(0, 200)}`);
  }
}

function assertNoLeak(res) {
  const headerBlob = Object.entries(res.headers)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(",") : v}`)
    .join("\n");
  if (res.body.includes(SECRET_MARKER) || headerBlob.includes(SECRET_MARKER)) {
    fail("raw cause leaked into the client-visible response");
  }
}

function assertOpaque500WithId(res) {
  const parsed = parse500Body(res);
  const cid = parsed?.error?.correlationId;
  if (typeof cid !== "string" || !ID_PATTERN.test(cid)) {
    fail(`500 body carries no well-formed error.correlationId (got ${JSON.stringify(cid)})`);
  }
  if (parsed.error.code !== "INTERNAL")
    fail(`expected error.code INTERNAL, got ${parsed.error.code}`);
  if (res.headers["x-keiko-correlation-id"] !== cid) {
    fail(`X-Keiko-Correlation-Id (${res.headers["x-keiko-correlation-id"]}) != body id (${cid})`);
  }
  assertNoLeak(res);
  return cid;
}

function assertDiagnosticIdentity(record, cid) {
  if (record.correlationId !== cid)
    fail("diagnostic record correlationId does not match the 500 id");
  if (record.source !== "server.top-level-catch")
    fail(`unexpected diagnostic source ${record.source}`);
  if (record.operation !== "server.request") fail(`unexpected operation ${record.operation}`);
  if (record.errorClass !== "Error") fail(`unexpected errorClass ${record.errorClass}`);
}

function assertDiagnosticMachineMetadata(record) {
  if (record.message !== "server-operation-failed")
    fail(`unexpected body-free summary ${record.message}`);
  if (record.code !== "OBSERVABILITY_GATE_FAILURE")
    fail(`machine error code was not retained (${record.code})`);
  if (record.gatewayRequestId !== "observability-gateway-request-7")
    fail(`gateway request id was not retained (${record.gatewayRequestId})`);
  if (record.partialUsage?.promptTokens !== 13 || record.partialUsage?.completionTokens !== 5)
    fail("partial usage counts were not retained");
}

function assertDiagnosticCaptured(records, cid) {
  if (records.length !== 1) fail(`expected exactly 1 diagnostic record, got ${records.length}`);
  const [record] = records;
  assertDiagnosticIdentity(record, cid);
  assertDiagnosticMachineMetadata(record);
  if (JSON.stringify(record).includes(SECRET_MARKER))
    fail("raw cause leaked into the operator diagnostic record");
}

async function assertClientIdHonoured(port, cookie) {
  const clientId = "gate-ui-req-0123456789";
  const echoed = await rawGet(port, "/api/projects", {
    cookie,
    "x-keiko-correlation-id": clientId,
  });
  const parsed = JSON.parse(echoed.body);
  if (
    echoed.headers["x-keiko-correlation-id"] !== clientId ||
    parsed.error.correlationId !== clientId
  ) {
    fail("a well-formed UI-supplied correlation id was not honoured end to end");
  }
}

// ─── Site probes 2-11: narrow, direct fault-injection against the real built dist ────────────────
//
// Each probe imports the REAL production module (never a fixture that restates its logic), injects
// a fault at the narrowest seam that reaches the site's own `emitServerDiagnostic`/log-port call,
// and returns the record(s) it produced. `assertShape` then checks the site-specific fields a
// regression at that exact call site would break. A bare `catch {}` regression at any site makes
// `run()` return zero records, which `runProbe` below turns into a hard gate failure.

function makeSinkTerminalTeeProbe() {
  const runId = `gate-sink-run-${randomUUID()}`;
  return {
    id: "sink.terminal-event-tee",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "sink.js")));
      const records = [];
      const sink = new mod.QueueEventSink({ diagnostics: { record: (r) => records.push(r) } });
      sink.emit({
        schemaVersion: "1",
        runId,
        fingerprint: "gate-fingerprint",
        seq: 1,
        ts: Date.now(),
        type: "run:failed",
      });
      return records;
    },
    assertShape(record) {
      check(
        record.correlationId === runId,
        `sink tee correlationId mismatch: ${record.correlationId}`,
      );
      check(record.operation === "harness.run.failed", `sink tee operation: ${record.operation}`);
      check(record.source === "sink.terminal-event", `sink tee source: ${record.source}`);
      check(record.errorClass === "HarnessRunFailed", `sink tee errorClass: ${record.errorClass}`);
      check(
        typeof record.message === "string" && record.message.length > 0,
        "sink tee message missing",
      );
    },
  };
}

async function loadVaultModule() {
  return import("@oscharko-dev/keiko-memory-vault");
}

function makeMemoryHandlerVaultProbe(id, operation, source, throwingVault) {
  return {
    id,
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "memory-handlers.js")));
      const vaultMod = await loadVaultModule();
      const records = [];
      const vault = throwingVault(vaultMod);
      const deps = {
        memoryVault: vault,
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      const ctx = { params: { id: "gate-memory-id" }, url: new URL("http://127.0.0.1/api/memory") };
      const result = mod[operation.handlerName](ctx, deps);
      check(result.status === 500, `${id} expected 500, got ${result.status}`);
      return records;
    },
    assertShape(record) {
      check(record.operation === operation.label, `${id} operation: ${record.operation}`);
      check(record.source === source, `${id} source: ${record.source}`);
      check(record.errorClass === "MemoryStorageError", `${id} errorClass: ${record.errorClass}`);
      check(
        typeof record.correlationId === "string" && record.correlationId.length > 0,
        `${id} correlationId missing`,
      );
    },
  };
}

function makeMemoryGetProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handleGetMemory",
    { handlerName: "handleGetMemory", label: "memory.get" },
    "memory-handlers.handleGetMemory",
    (vaultMod) => ({
      getMemory() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-get-failure");
      },
    }),
  );
}

function makeMemoryListProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handleListMemories",
    { handlerName: "handleListMemories", label: "memory.list" },
    "memory-handlers.handleListMemories",
    (vaultMod) => ({
      listMemoryCenterPage() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-list-failure");
      },
    }),
  );
}

function makeMemoryPinProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handlePinMemory",
    { handlerName: "handlePinMemory", label: "memory.pin" },
    "memory-handlers.handlePinMemory",
    (vaultMod) => ({
      getMemory() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-pin-failure");
      },
    }),
  );
}

const VOICE_OFFER_SDP =
  "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n";

function voiceGateSession() {
  return {
    sessionId: "gate-sess-1",
    idempotencyKey: "gate-idem-1",
    profile: "full-realtime",
    capabilities: { speechToText: true, speechOutput: false, realtimeVoice: true },
    providerLocality: undefined,
    chatContext: undefined,
    hostSeq: 0,
    lastClientSeq: 0,
    replay: [],
    replayStart: 0,
    detachedAt: undefined,
    terminal: false,
  };
}

function makeVoiceRealtimeNegotiationProbe() {
  const correlationId = `gate-voice-${randomUUID()}`;
  return {
    id: "voice-realtime.negotiation-failure",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "voice-realtime.js")));
      const records = [];
      const conn = new mod.VoiceControlConnection({
        socket: {
          send() {
            // No-op fake socket: this probe only drives the negotiation-failure diagnostic, never
            // asserts on outbound frames.
          },
          close() {
            // No-op: see above.
          },
        },
        session: voiceGateSession(),
        negotiate: () => Promise.resolve({ ok: false, kind: "transport" }),
        redact: (value) => value,
        correlationId,
        diagnostics: { record: (r) => records.push(r) },
      });
      conn.start(false);
      await conn.receive(
        JSON.stringify({
          protocolVersion: "1",
          sessionId: "gate-sess-1",
          seq: 1,
          direction: "client-to-host",
          kind: "signal.sdp.offer",
          sdp: VOICE_OFFER_SDP,
        }),
      );
      return records;
    },
    assertShape(record) {
      check(
        record.correlationId === correlationId,
        `voice negotiate correlationId: ${record.correlationId}`,
      );
      check(
        record.operation === "voice.realtime.negotiate",
        `voice negotiate operation: ${record.operation}`,
      );
      check(record.source === "voice.realtime", `voice negotiate source: ${record.source}`);
      check(record.code === "transport", `voice negotiate code: ${record.code}`);
    },
  };
}

function makeRetentionPolicyProbe() {
  return {
    id: "memory-maintenance-handlers.resolveMemoryRetentionPolicy",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "memory-maintenance-handlers.js"))
      );
      const records = [];
      const deps = {
        env: { KEIKO_MEMORY_RETENTION_MAX_AGE_DAYS: "not-a-number" },
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      const resolution = mod.resolveMemoryRetentionPolicy(deps);
      check(resolution.ok === false, "resolveMemoryRetentionPolicy did not fail closed");
      return records;
    },
    assertShape(record) {
      check(
        record.operation === "memory.maintenance.retention-policy",
        `retention-policy operation: ${record.operation}`,
      );
      check(
        record.source === "memory-maintenance-handlers.resolveMemoryRetentionPolicy",
        `retention-policy source: ${record.source}`,
      );
      check(record.errorClass === "TypeError", `retention-policy errorClass: ${record.errorClass}`);
    },
  };
}

function makeAutonomyModeProbe() {
  return {
    id: "memory-maintenance-handlers.resolveMaintenanceAutonomyMode",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "memory-maintenance-handlers.js"))
      );
      const records = [];
      const deps = {
        store: {
          readMemoryAutonomyPolicy() {
            throw new Error("gate-store-unreadable");
          },
        },
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      mod.resolveMaintenanceAutonomyMode(deps);
      return records;
    },
    assertShape(record) {
      check(
        record.operation === "memory.maintenance.autonomy-mode",
        `autonomy-mode operation: ${record.operation}`,
      );
      check(
        record.source === "memory-maintenance-handlers.resolveMaintenanceAutonomyMode",
        `autonomy-mode source: ${record.source}`,
      );
      check(record.errorClass === "Error", `autonomy-mode errorClass: ${record.errorClass}`);
    },
  };
}

function makeConsolidationLogPortProbe() {
  return {
    id: "memory-consolidation.log-port.sink-failed",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-memory-consolidation", "log-port.js")));
      const records = [];
      let calls = 0;
      const sink = {
        write(event) {
          calls += 1;
          if (calls === 1) throw new Error("gate-consolidation-sink-write-failure");
          records.push(event);
        },
      };
      mod.emitConsolidationLogEvent(sink, { category: "consolidation", op: "gate.probe.op" });
      return records;
    },
    assertShape(record) {
      check(
        record.category === "diagnostic",
        `consolidation log-port category: ${record.category}`,
      );
      check(
        record.op === "consolidation.log.sink-failed",
        `consolidation log-port op: ${record.op}`,
      );
      check(record.level === "error", `consolidation log-port level: ${record.level}`);
      check(
        record.extra?.droppedOpDigest === "2b1c9df7297b97cf",
        "consolidation log-port droppedOpDigest not retained",
      );
      check(record.extra?.droppedOp === undefined, "consolidation log-port leaked droppedOp");
      check(
        typeof record.errorKind === "string" && record.errorKind.length > 0,
        "consolidation log-port errorKind missing",
      );
    },
  };
}

const CONSOLIDATION_CLUSTER_BODIES = ["use tabs", "prefer compact diffs", "keep PR titles short"];

async function buildConsolidationClusterRecords() {
  const fixtures = await import("@oscharko-dev/keiko-contracts/memory-fixtures");
  return CONSOLIDATION_CLUSTER_BODIES.map((body, index) =>
    fixtures.makeMemoryRecord({
      id: `gate-consolidation-m-${String(index)}`,
      body,
      createdAt: 100 * (index + 1),
      updatedAt: 100 * (index + 1),
    }),
  );
}

function consolidationOptions(_records, sink) {
  let edgeCounter = 0;
  let reviewCounter = 0;
  const nextEdgeId = () => {
    edgeCounter += 1;
    return `gate-edge-${String(edgeCounter)}`;
  };
  const nextReviewItemId = () => {
    reviewCounter += 1;
    return `gate-review-${String(reviewCounter)}`;
  };
  return {
    nowMs: 1_700_000_000_000,
    newEdgeId: nextEdgeId,
    newReviewItemId: nextReviewItemId,
    jaccardThreshold: 0,
    staleConfidenceThreshold: 0.3,
    maxAgeMs: 90 * 24 * 60 * 60 * 1000,
    maxClustersPerRun: 100,
    maxRecordsPerRun: 1000,
    summaryGenerator: () => {
      throw new Error("gate-summary-generator-failure");
    },
    logSink: sink,
  };
}

function makeConsolidationSummaryFallbackProbe() {
  return {
    id: "memory-consolidation.summary-fallback",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-memory-consolidation", "consolidate.js")));
      const records = [];
      const sink = { write: (event) => records.push(event) };
      const clusterRecords = await buildConsolidationClusterRecords();
      mod.runConsolidation(clusterRecords, consolidationOptions(clusterRecords, sink));
      return records;
    },
    assertShape(record) {
      check(record.category === "consolidation", `summary-fallback category: ${record.category}`);
      check(record.op === "consolidation.summary.fallback", `summary-fallback op: ${record.op}`);
      check(
        record.extra?.reason === "generator-threw",
        `summary-fallback reason: ${record.extra?.reason}`,
      );
    },
  };
}

function makeKeychainFallbackProbe() {
  return {
    id: "security.macos-keychain.fallback",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-security", "macos-keychain.js")));
      const records = [];
      const sink = { write: (event) => records.push(event) };
      const error = Object.assign(new Error("gate-keychain-failure"), { code: "ENOENT" });
      mod.emitKeychainFallback(sink, error, () => 42);
      return records;
    },
    assertShape(record) {
      check(record.category === "security", `keychain fallback category: ${record.category}`);
      check(record.op === "security.keychain.fallback", `keychain fallback op: ${record.op}`);
      check(record.level === "warn", `keychain fallback level: ${record.level}`);
      check(record.durationMs === 42, `keychain fallback durationMs: ${record.durationMs}`);
      check(typeof record.extra?.reasonKind === "string", "keychain fallback reasonKind missing");
      check(
        typeof record.extra?.boundedExitKind === "string",
        "keychain fallback boundedExitKind missing",
      );
    },
  };
}

// #3532: the Quality Intelligence capsule resolver used to swallow a knowledge-store open failure
// and degrade silently to QI_CAPSULE_UNAVAILABLE. The failure is now reported once, on the operator
// diagnostic path, before the resolver degrades to its empty result.
function makeQualityIntelligenceCapsuleStoreProbe() {
  const correlationId = `gate-qi-capsule-${randomUUID()}`;
  return {
    id: "quality-intelligence.capsule-store-open",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "qualityIntelligence/capsuleAdapter.js"))
      );
      const root = mkdtempSync(join(tmpdir(), "keiko-gate-qi-capsule-"));
      try {
        // A regular file where the knowledge-store directory belongs makes every open fail.
        writeFileSync(join(root, "local-knowledge"), "occupied");
        const records = [];
        const resolver = mod.makeCapsuleResolver(
          { uiDbPath: join(root, "ui.db"), diagnostics: { record: (r) => records.push(r) } },
          correlationId,
        );
        const documents = resolver?.capsule("gate-capsule");
        check(
          Array.isArray(documents) && documents.length === 0,
          "qi capsule resolver did not degrade to an empty result",
        );
        resolver?.close();
        return records;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    assertShape(record) {
      check(
        record.correlationId === correlationId,
        `qi capsule correlationId: ${record.correlationId}`,
      );
      check(
        record.operation === "quality-intelligence.capsule-source",
        `qi capsule operation: ${record.operation}`,
      );
      check(record.source === "qi.capsule-adapter", `qi capsule source: ${record.source}`);
      check(
        record.message ===
          "Quality Intelligence could not open the knowledge store for a capsule source.",
        `qi capsule message: ${record.message}`,
      );
      check(
        typeof record.errorClass === "string" && record.errorClass.length > 0,
        "qi capsule errorClass missing",
      );
    },
  };
}

export const SITE_PROBES = [
  makeSinkTerminalTeeProbe(),
  makeMemoryGetProbe(),
  makeMemoryListProbe(),
  makeMemoryPinProbe(),
  makeVoiceRealtimeNegotiationProbe(),
  makeRetentionPolicyProbe(),
  makeAutonomyModeProbe(),
  makeConsolidationLogPortProbe(),
  makeConsolidationSummaryFallbackProbe(),
  makeKeychainFallbackProbe(),
  makeQualityIntelligenceCapsuleStoreProbe(),
];

async function runProbe(probe, exercised) {
  let records;
  try {
    records = await probe.run();
  } catch (error) {
    fail(`site '${probe.id}' threw while exercising: ${String(error?.stack ?? error)}`);
    return;
  }
  if (records.length !== 1) {
    fail(`site '${probe.id}' expected exactly 1 record, got ${records.length}`);
    return;
  }
  try {
    probe.assertShape(records[0]);
  } catch (error) {
    fail(`site '${probe.id}' shape assertion failed: ${String(error?.stack ?? error)}`);
    return;
  }
  exercised.push(probe.id);
}

async function runServerTopLevelSite(exercised) {
  const mod = await loadServerModule();
  const records = [];
  const { server, port, cookie } = await startServer(mod, records);
  try {
    const cid = assertOpaque500WithId(await rawGet(port, "/api/projects", { cookie }));
    assertDiagnosticCaptured(records, cid);
    await assertClientIdHonoured(port, cookie);
    exercised.push(SERVER_TOP_LEVEL_SITE_ID);
  } finally {
    await new Promise((res) => server.close(res));
  }
}

// The static check scans the whole tree against the legacy register. Tests of the probe wiring pass
// their own findings, so they do not depend on the tree they run in.
export async function main(findStaticViolations = failurePathRegisterViolations) {
  const staticViolations = findStaticViolations();
  if (staticViolations.length > 0) {
    const sites = staticViolations
      .map(
        (finding) => `${finding.path}:${String(finding.line)} ${finding.owner} (${finding.kind})`,
      )
      .join(", ");
    fail(
      `failure path(s) outside ${FAILURE_PATH_REGISTER_PATH}: ${sites}. Record the failure through ` +
        "the owning log port or rethrow it; a stale-register-entry means a listed path is gone: run " +
        "`node scripts/check-error-observability.mjs --prune-register` and commit the smaller register.",
    );
  }
  const exercised = [];
  await runServerTopLevelSite(exercised);
  // Exercise the runtime sites in registration order so the receipt is deterministic.
  await Array.fromAsync(SITE_PROBES, (probe) => runProbe(probe, exercised));
  if (exercised.length < MIN_STRATIFIED_SITES) {
    fail(`only ${exercised.length} distinct sites were exercised, need >= ${MIN_STRATIFIED_SITES}`);
  }
  console.log(
    `check:error-observability PASS — ${String(exercised.length)} distinct call sites verified ` +
      `(${exercised.join(", ")}).`,
  );
}

if (startedDirectly(import.meta)) {
  try {
    if (process.argv.includes("--prune-register")) {
      const { before, after } = pruneFailurePathRegister();
      console.log(
        `check:error-observability register pruned: ${String(before)} -> ${String(after)} entries.`,
      );
    } else {
      await main();
    }
  } catch (error) {
    fail(`unexpected gate error: ${String(error?.stack ?? error)}`);
  }
}
