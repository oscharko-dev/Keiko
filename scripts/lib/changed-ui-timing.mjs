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

function queriedById(target, query) {
  if (name(query?.callee) !== "findByTestId") return false;
  const result = query.parent;
  if (result === target || query === target) return true;
  const binding = result.type === "AwaitExpression" ? result.parent : result;
  return binding.type === "VariableDeclarator" && binding.id.name === target.name;
}

function readKind(source, node, target, query) {
  const matcher = name(node.callee);
  if (matcher === "toHaveFocus") return "focus";
  if (
    matcher === "toHaveAttribute" &&
    ["data-state", "data-status"].includes(node.arguments[0]?.value)
  )
    return "status";
  if (
    ["toBeEnabled", "toBeDisabled", "toHaveTextContent"].includes(matcher) &&
    queriedById(target, query)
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
  const members = source.getTokens(node).map((token) => token.value);
  if (members.includes("activeElement")) return "focus";
  if (members.includes("scrollTop") || members.includes("scrollLeft")) return "scroll";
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
  if (outer && /^toHaveBeenCalled/u.test(matcher)) {
    pending.set(outer, { ...pending.get(outer), mock: true });
    return;
  }
  const sequence = pending.get(outer ?? owner);
  if (!sequence) return;
  if (sequence.mock) {
    checkMockResult(context, node, target, outer);
  }
  if (sequence.query) checkQueryResult(context, node, target, sequence, outer);
}

function checkMockResult(context, node, target, outer) {
  if (outer || name(node.callee) !== "toBeInTheDocument") return;
  if (/^getBy(?:Text|TestId)$/u.test(name(target.callee))) {
    context.report({ node, messageId: "mock" });
  }
}

function checkQueryResult(context, node, target, sequence, outer) {
  const kind = readKind(context.sourceCode, node, target, sequence.query);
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
        if (isQuery(node)) pending.set(owner, { query: node, observed: new Set() });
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
  return new Linter({ allowInlineConfig: false }).verify(source, config, filename);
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
