// SonarCloud's S6557 asks for `startsWith`/`endsWith` where a regular expression only anchors a
// fixed text. `eslint-plugin-sonarjs` does not ship that rule, so the local Sonar check passed a
// line SonarCloud rejected. This covers the regular-expression form of it.
const LITERAL_CHARACTER = String.raw`(?:[^\\^$.*+?()[\]{}|]|\\[^\dA-Za-z])`;
const ANCHORED_TEXT = new RegExp(
  String.raw`^(?:\^${LITERAL_CHARACTER}+|${LITERAL_CHARACTER}+\$)$`,
  "u",
);

export function anchorsFixedText(regex) {
  return regex !== undefined && !/[imy]/u.test(regex.flags) && ANCHORED_TEXT.test(regex.pattern);
}

// The literal a `const` in scope was given.
function constantRegex(name, scope) {
  for (let current = scope; current !== null; current = current.upper) {
    const definition = current.set.get(name)?.defs[0];
    if (definition === undefined) continue;
    const literal = definition.parent?.kind === "const" ? definition.node.init : undefined;
    return literal?.regex === undefined ? undefined : literal;
  }
  return undefined;
}

// The literal itself, or a named one.
function regexOf(node, scope) {
  if (node.type === "Identifier") return constantRegex(node.name, scope);
  return node.type === "Literal" && node.regex !== undefined ? node : undefined;
}

export const startsEndsRule = {
  meta: { type: "suggestion", schema: [] },
  create(context) {
    return {
      "CallExpression[callee.property.name='test']"(node) {
        const literal = regexOf(node.callee.object, context.sourceCode.getScope(node));
        if (literal === undefined || !anchorsFixedText(literal.regex)) return;
        const method = literal.regex.pattern.startsWith("^") ? "startsWith" : "endsWith";
        context.report({ node: literal, message: `Use 'String#${method}' method instead.` });
      },
    };
  },
};

// Not `keiko-sonar`: eslint.config.js already gives that name to another plugin, and ESLint refuses
// two plugins of one name for the same file.
export const KEIKO_SONAR_PLUGIN = "keiko-sonar-profile";
export const KEIKO_SONAR_PREFIX = `${KEIKO_SONAR_PLUGIN}/`;
export const STARTS_ENDS_RULE = `${KEIKO_SONAR_PREFIX}S6557`;
export const keikoSonarPlugin = { rules: { S6557: startsEndsRule } };

// SonarCloud judges new code, and many older lines carry the same form: report added lines only.
export function addedLines(diff) {
  const lines = new Set();
  for (const hunk of diff.matchAll(/^@@ [^+]*\+(\d+)(?:,(\d+))? @@/gmu)) {
    const start = Number(hunk[1]);
    for (let offset = 0; offset < Number(hunk[2] ?? 1); offset += 1) lines.add(start + offset);
  }
  return lines;
}

export function onAddedLines(findings, diffOf) {
  return findings.filter(
    (finding) =>
      finding.rule !== STARTS_ENDS_RULE || addedLines(diffOf(finding.path)).has(finding.line),
  );
}
