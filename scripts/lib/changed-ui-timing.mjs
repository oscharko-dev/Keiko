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

function isStateAssertion(node) {
  return (
    node.type === "CallExpression" &&
    name(node.callee) === "toHaveAttribute" &&
    ["data-state", "data-status"].includes(node.arguments[0]?.value)
  );
}

function isInteraction(node) {
  return ["focus", "blur", "click", "type", "tab", "keyboard", "act"].includes(name(node.callee));
}

// Each test and helper has its own sequence. A query in a click argument runs before
// the click, and a query inside a callback cannot affect the surrounding test.
function enclosingFunction(source, node) {
  return source.getAncestors(node).findLast((ancestor) => ancestor.type.includes("Function"));
}

function stateRead(node) {
  const member = name(node);
  if (["toHaveFocus", "activeElement"].includes(member)) return "focus";
  if (["scrollTop", "scrollLeft"].includes(member)) return "scroll";
  return undefined;
}

function assertion(context, pending, node, state) {
  const owner = enclosingFunction(context.sourceCode, node);
  const call = owner?.parent;
  if (
    call?.type === "CallExpression" &&
    name(call.callee) === "waitFor" &&
    call.parent.type === "AwaitExpression"
  ) {
    pending.get(enclosingFunction(context.sourceCode, call))?.delete(state);
    return;
  }
  if (pending.get(owner)?.has(state)) context.report({ node, messageId: "unsettled" });
}

const noUnsettledAssertion = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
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
        if (isQuery(node)) pending.set(owner, new Set(["focus", "scroll", "status"]));
        if (isInteraction(node)) pending.delete(owner);
        if (isStateAssertion(node)) assertion(context, pending, node, "status");
      },
      "MemberExpression:exit"(node) {
        const state = stateRead(node);
        if (!state) return;
        const inExpect = source
          .getAncestors(node)
          .some(
            (ancestor) => ancestor.type === "CallExpression" && name(ancestor.callee) === "expect",
          );
        if (inExpect || name(node) === "toHaveFocus") {
          assertion(context, pending, node, state);
        }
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
