// The shell rules SonarCloud has reported on this repository that a line reader can judge (PR 5055):
// the local analyzer has no shell support, so a clean local scan says nothing about them.

const BASH = /^#!.*\bbash\b/u;
const SINGLE_BRACKET = /(?:^|[;&|(]|\b(?:if|elif|while|until)\b)\s*(?:!\s*)?\[\s/u;
const FUNCTION_HEAD = /^\s*(?:function\s+)?[A-Za-z_][\w-]*\s*\(\)\s*\{(.*)$/u;
const POSITIONAL = /\$\{?[1-9]/u;
const BOUND = /\b[A-Za-z_]\w*=(?:"\$\{?[1-9][^"]*"|\$\{?[1-9]\}?)/gu;
const HEREDOC = /<<-?\s*["']?([A-Za-z_]\w*)["']?/u;

/** The script's own lines with comments and here-documents blanked, numbering kept. */
function codeLines(text) {
  let end;
  return text.split("\n").map((line) => {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      return "";
    }
    end = HEREDOC.exec(line)?.[1];
    return line.replace(/(^|\s)#.*$/u, "$1");
  });
}

function unboundPositional(line) {
  return POSITIONAL.test(line.replace(BOUND, ""));
}

/** S7679: a function reads a positional parameter without giving it a name first. */
function functionLines(lines) {
  const found = [];
  let inside = false;
  lines.forEach((line, index) => {
    const head = FUNCTION_HEAD.exec(line);
    const body = head === null ? line : head[1];
    if (head === null && !inside) return;
    if (unboundPositional(body)) found.push(index);
    inside = !(head === null ? /^\}/u.test(line) : body.trimEnd().endsWith("}"));
  });
  return found;
}

/** S131: a `case` closes without a `*)` arm. */
function casesWithoutDefault(lines) {
  const found = [];
  const open = [];
  lines.forEach((line, index) => {
    if (/\bcase\s+\S.*\sin\b/u.test(line)) open.push({ index, fallback: false });
    const current = open.at(-1);
    if (current === undefined) return;
    if (/(?:^|\s|;;)\(?\*\)/u.test(line)) current.fallback = true;
    if (/(?:^|[\s;])esac\b/u.test(line)) {
      open.pop();
      if (!current.fallback) found.push(current.index);
    }
  });
  return found;
}

/** Findings of one script as `rule path:line`. */
export function shellRuleFindings(path, text) {
  const lines = codeLines(text);
  const single = BASH.test(text)
    ? lines.flatMap((line, index) => (SINGLE_BRACKET.test(line) ? [index] : []))
    : [];
  return [
    ["shelldre:S7688", single],
    ["shelldre:S7679", functionLines(lines)],
    ["shelldre:S131", casesWithoutDefault(lines)],
  ].flatMap(([rule, found]) => found.map((index) => `${rule} ${path}:${String(index + 1)}`));
}
