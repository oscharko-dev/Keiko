// Reuse the repository's determinism checks for the UI, which has a separate ESLint config.
// A changed test file is checked as a whole, including waits in previously unchanged helpers.
import { Linter } from "eslint";
import tseslint from "typescript-eslint";

import { testDeterminismPlugin } from "./eslint-test-determinism.mjs";

function name(node) {
  if (node?.type === "Identifier") return node.name;
  return node?.type === "MemberExpression" ? node.property.name : undefined;
}

function isQuery(node) {
  return node.type === "CallExpression" && /^find(?:All)?By[A-Z]/u.test(name(node.callee));
}

function assertionTarget(node) {
  let receiver = node.callee.object;
  while (receiver?.type === "MemberExpression") receiver = receiver.object;
  if (receiver?.type !== "CallExpression" || name(receiver.callee) !== "expect") return undefined;
  return receiver.arguments[0];
}

function queriedById(source, target, queries) {
  let result = target;
  if (target.type === "Identifier") {
    const reference = source.getScope(target).references.find((ref) => ref.identifier === target);
    result = reference?.resolved?.defs[0]?.node.init;
  }
  const query = result?.type === "AwaitExpression" ? result.argument : result;
  return queries.has(query);
}

function rememberQuery(pending, owner, node) {
  const ids = pending.get(owner)?.ids ?? new Set();
  if (name(node.callee) === "findByTestId") ids.add(node);
  pending.set(owner, { ids, observed: new Set() });
}

function readKind(source, node, target, ids) {
  const matcher = name(node.callee);
  if (matcher === "toHaveFocus") return "focus";
  if (
    matcher === "toHaveAttribute" &&
    ["data-state", "data-status"].includes(node.arguments[0]?.value)
  )
    return "status";
  if (
    ["toBeEnabled", "toBeDisabled", "toHaveTextContent"].includes(matcher) &&
    queriedById(source, target, ids)
  )
    return "status";
  return stateRead(source, target);
}

function isInteraction(node) {
  return ["focus", "blur", "click", "type", "tab", "keyboard", "act"].includes(name(node.callee));
}

// Each test and helper has its own sequence. A query in a click argument runs before
// the click, and a query inside a callback cannot affect the surrounding test.
function enclosingFunction(source, node) {
  return source.getAncestors(node).findLast((ancestor) => ancestor.type.includes("Function"));
}

function stateRead(source, node) {
  const members = new Set(source.getTokens(node).map((token) => token.value));
  if (members.has("activeElement")) return "focus";
  if (members.has("scrollTop") || members.has("scrollLeft")) return "scroll";
  return undefined;
}

function waitOwner(source, owner) {
  const call = owner?.parent;
  if (
    call?.type !== "CallExpression" ||
    name(call.callee) !== "waitFor" ||
    call.parent.type !== "AwaitExpression"
  )
    return undefined;
  return enclosingFunction(source, call);
}

function checkAssertion(context, pending, node, owner) {
  const target = assertionTarget(node);
  if (!target) return;
  const source = context.sourceCode;
  const outer = waitOwner(source, owner);
  const matcher = name(node.callee);
  if (outer && matcher?.startsWith("toHaveBeenCalled")) {
    pending.set(outer, { ...pending.get(outer), mock: true });
    return;
  }
  const sequence = pending.get(outer ?? owner);
  if (!sequence) return;
  if (sequence.mock) {
    checkMockResult(context, node, target, outer);
  }
  if (sequence.ids) checkQueryResult(context, node, target, sequence, outer);
}

function checkMockResult(context, node, target, outer) {
  if (outer || name(node.callee) !== "toBeInTheDocument") return;
  if (/^getBy(?:Text|TestId)$/u.test(name(target.callee))) {
    context.report({ node, messageId: "mock" });
  }
}

function checkQueryResult(context, node, target, sequence, outer) {
  const kind = readKind(context.sourceCode, node, target, sequence.ids);
  if (!kind) return;
  const key = kind + "/" + context.sourceCode.getText(node);
  if (outer) sequence.observed.add(key);
  else if (!sequence.observed.has(key)) context.report({ node, messageId: "unsettled" });
}

const noUnsettledAssertion = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      mock: "A mock call records a request. Await the rendered result before checking it.",
      unsettled:
        "Await the focus, scroll or status being asserted. For a layout contract, assert at commit time.",
    },
  },
  create(context) {
    const pending = new Map();
    const source = context.sourceCode;
    return {
      "CallExpression:exit"(node) {
        const owner = enclosingFunction(source, node);
        if (isQuery(node)) rememberQuery(pending, owner, node);
        if (isInteraction(node)) pending.delete(owner);
        checkAssertion(context, pending, node, owner);
      },
    };
  },
};

const rules = {
  "no-fixed-sleep": testDeterminismPlugin.rules["no-fixed-sleep"],
  "no-unguarded-wall-clock-assertion":
    testDeterminismPlugin.rules["no-unguarded-wall-clock-assertion"],
  "no-unsettled-ui-assertion": noUnsettledAssertion,
};

function lintTest(source, filename) {
  const config = {
    files: ["**/*.{js,jsx,ts,tsx,mts,cts,mjs,cjs}"],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { timing: { rules } },
    rules: Object.fromEntries(Object.keys(rules).map((id) => ["timing/" + id, "error"])),
  };
  // The UI's own lint directives name plugins this linter does not load. ESLint reports each as a
  // missing rule; only parse errors and the timing rules belong to this check.
  return new Linter({ allowInlineConfig: false })
    .verify(source, config, filename)
    .filter((message) => message.ruleId === null || message.ruleId.startsWith("timing/"));
}

export function changedUiTimingFailures(files, run) {
  const failures = [];
  for (const file of files) {
    const source = run(["show", "HEAD:" + file]);
    for (const message of lintTest(source, file)) {
      failures.push(`test-timing: FAIL - ${file}:${String(message.line)} ${message.message}`);
    }
  }
  return failures;
}
