// The shell rules SonarCloud has reported on this repository that a line reader can judge (PR 5055):
// the local analyzer has no shell support, so a clean local scan says nothing about them.

const BASH = /^#!.*\bbash\b/u;
const SINGLE_BRACKET = /(?:^|[;&|({]|\b(?:if|elif|while|until|then|do|else)\b)\s*(?:!\s*)?\[\s/u;
// Neither head skips the space before the body: two adjacent repeats would backtrack over each other.
const KEYWORD_HEAD = /^\s*function\s+[A-Za-z_][\w-]*(?:\s*\(\))?(.*)/u;
const NAMED_HEAD = /^\s*[A-Za-z_][\w-]*\s*\(\)(.*)/u;
const functionHead = (line) => KEYWORD_HEAD.exec(line) ?? NAMED_HEAD.exec(line);
// A parameter with a default (`${2:-}`) is not reported by SonarCloud on this repository's scripts.
const POSITIONAL = /\$(?:[1-9]|\{[1-9]\})/u;
const BOUND = /\b[A-Za-z_]\w*=(?:"\$\{?[1-9][^"]*"|\$\{?[1-9]\}?)/gu;
const HEREDOC = /(?<!<)<<(?!<)-?\s*["']?([A-Za-z_]\w*)/u;

/** One character inside quotes: what it adds to the two readings of the line. */
function quoted(line, at, state) {
  const char = line[at];
  const double = state.quote === '"';
  const skipped = double && char === "\\" ? 2 : 1;
  if (double) state.text += line.slice(at, at + skipped);
  if (char === state.quote) {
    state.code += char;
    state.quote = undefined;
  }
  return skipped;
}

function bare(line, at, state) {
  const char = line[at];
  if (char === "#" && (at === 0 || /\s/u.test(line[at - 1]))) return line.length;
  const taken = char === "\\" ? line.slice(at, at + 2) : char;
  if (char === '"' || char === "'") state.quote = char;
  state.code += taken;
  state.text += taken;
  return taken.length;
}

/**
 * The script line by line, numbering kept: `code` without comments, here-documents and the content
 * of quotes; `text` with the content of double quotes, where the shell still expands.
 */
function scriptLines(script) {
  const state = { quote: undefined, code: "", text: "" };
  let end;
  return script.split("\n").map((line) => {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      return { code: "", text: "" };
    }
    Object.assign(state, { code: "", text: "" });
    let at = 0;
    while (at < line.length) at += (state.quote === undefined ? bare : quoted)(line, at, state);
    if (/(?<!<)<<(?!<)/u.test(state.code) && !shifts(state.code)) {
      end = HEREDOC.exec(line)?.[1];
    }
    return { code: state.code, text: state.text };
  });
}

/** `<<` inside `(( … ))` shifts a number and opens no here-document. */
function shifts(code) {
  const open = code.indexOf("((");
  return open !== -1 && code.slice(open + 2).includes("<<");
}

function count(text, char) {
  return text.split(char).length - 1;
}

/** How deep the function body still is after this line; undefined while its opener is awaited. */
function depthAfter(body, code) {
  const opener = body.opener ?? /[{(]/u.exec(code)?.[0];
  if (opener === undefined) return undefined;
  body.opener = opener;
  return (body.depth ?? 0) + count(code, opener) - count(code, opener === "{" ? "}" : ")");
}

/** S7679: a function reads a positional parameter without giving it a name first. */
function functionLines(lines) {
  const found = [];
  let body;
  lines.forEach(({ code, text }, index) => {
    const head = functionHead(code);
    if (head !== null) body = {};
    if (body === undefined) return;
    const own = head === null ? text : (functionHead(text)?.[1] ?? "");
    if (POSITIONAL.test(own.replace(BOUND, ""))) found.push(index);
    body.depth = depthAfter(body, head === null ? code : head[1]);
    if (body.depth !== undefined && body.depth <= 0) body = undefined;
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

/** Findings of one script as `rule path:line`; a line marked NOSONAR is SonarCloud's too. */
export function shellRuleFindings(path, script) {
  const lines = scriptLines(script);
  const marked = script.split("\n").map((line) => line.includes("NOSONAR"));
  const code = lines.map((line) => line.code);
  const single = BASH.test(script)
    ? code.flatMap((line, index) => (SINGLE_BRACKET.test(line) ? [index] : []))
    : [];
  return [
    ["shelldre:S7688", single],
    ["shelldre:S7679", functionLines(lines)],
    ["shelldre:S131", casesWithoutDefault(code)],
  ].flatMap(([rule, found]) =>
    found.filter((at) => !marked[at]).map((at) => `${rule} ${path}:${String(at + 1)}`),
  );
}
