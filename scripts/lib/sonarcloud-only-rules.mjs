// Rules that SonarCloud reports on a pull request and the local SonarJS scan cannot: PowerShell
// negation and complexity (powershelldre:S8622, S3776) and command-line values that reach a
// process, a path, a database or an address unchecked (jssecurity). A heuristic first version,
// measured against the findings of pull request 5059. It reads one file at a time.
import ts from "typescript";

export const POWERSHELL_COMPLEXITY_LIMIT = 15;

// What PowerShell reads as text, not code: block comment, both here-strings, both quotes, comment.
const POWERSHELL_TEXT = new RegExp(
  [
    /<#[\s\S]*?#>/u,
    /@"\r?\n[\s\S]*?\n"@/u,
    /@'\r?\n[\s\S]*?\n'@/u,
    /'(?:[^']|'')*'/u,
    /"(?:`[\s\S]|""|[^"`])*"/u,
    /#[^\n]*/u,
  ]
    .map((part) => part.source)
    .join("|"),
  "gu",
);

// Blanks comments and string contents but keeps every line, so that only code is judged.
export function powershellCode(source) {
  const blank = (text) => text.replace(/[^\n]/gu, " ");
  return source.replace(POWERSHELL_TEXT, blank);
}

export function powershellNegations(source) {
  return powershellCode(source)
    .split("\n")
    .flatMap((text, index) =>
      [...text.matchAll(/(?<![\w!])!(?!=)/gu)].map(() => ({
        line: index + 1,
        rule: "powershell-negation",
        message: "write -not instead of !",
      })),
    );
}

const BLOCKS = /^(?:if|for|foreach|while|switch|catch|do|trap)$/iu;
const FLAT = /^(?:elseif|else)$/iu;

const lineOf = (code, index) => code.slice(0, index).split("\n").length;

const functionAt = (code, match) => ({
  name: /^\s+([\w:-]+)/u.exec(code.slice(match.index + match[0].length))?.[1] ?? "(unnamed)",
  score: 0,
  line: lineOf(code, match.index),
});

function closeBlock(scan, limit, end) {
  const frame = scan.stack.pop();
  scan.closedDo = frame?.loop === true;
  if (frame?.name === undefined || frame.score <= limit) return;
  scan.findings.push({
    line: frame.line,
    end,
    rule: "powershell-complexity",
    message: `function ${frame.name} scores ${String(frame.score)}, limit ${String(limit)}`,
  });
}

function countOperator(scan, current, operator) {
  if (scan.operator !== operator) current.score += 1;
  scan.operator = operator;
}

// A branch or loop counts one plus its depth, `else` and each run of one logical operator one.
function weigh(scan, token) {
  const current = scan.stack.findLast((frame) => frame.name !== undefined);
  if (current === undefined) return;
  // The `while` or `until` behind a `do` block is that loop's condition, counted with its `do`.
  const closesDo = scan.closedDo && /^while$/iu.test(token);
  if (token !== "\n") scan.closedDo = false;
  if (closesDo) return;
  if (/^-(?:and|or)$/iu.test(token)) countOperator(scan, current, token.toLowerCase());
  else if (token === ";" || token === "\n") scan.operator = undefined;
  else if (BLOCKS.test(token)) {
    const inner = scan.stack.slice(scan.stack.indexOf(current) + 1);
    current.score += 1 + inner.filter((frame) => frame.block).length;
    scan.open = { block: true, loop: /^do$/iu.test(token) };
  } else if (FLAT.test(token)) {
    current.score += 1;
    scan.open = { block: true };
  }
}

// An approximation of cognitive complexity, enough to name a function that needs splitting.
export function powershellComplexity(source, limit = POWERSHELL_COMPLEXITY_LIMIT) {
  const code = powershellCode(source);
  const scan = { stack: [], findings: [], open: undefined, operator: undefined };
  for (const match of code.matchAll(/(?<![$\w.-])-?[A-Za-z][\w-]*|[{}\n;]/gu)) {
    const [token] = match;
    if (token === "{") {
      scan.stack.push(scan.open ?? {});
      scan.open = undefined;
    } else if (token === "}") closeBlock(scan, limit, lineOf(code, match.index));
    else if (/^(?:function|filter)$/iu.test(token)) scan.open = functionAt(code, match);
    else weigh(scan, token);
  }
  return scan.findings;
}

const PROCESS_CALLS = /^(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)$/u;
const PATH_CALLS =
  /^(?:readFile|writeFile|appendFile|readdir|mkdir|rm|rmdir|unlink|cp|copyFile|rename|open|createReadStream|createWriteStream|mkdtemp|chmod|symlink)(?:Sync)?$/u;
const ADDRESS_CALLS = /^(?:fetch|URL|DatabaseSync|Database|Client|Pool|connect)$/u;
const QUERY_CALLS = /^(?:query|prepare)$/u;
// Calls that hand their input on unchanged enough to stay what a person typed.
const CARRIES =
  /^(?:join|resolve|normalize|dirname|basename|pathToFileURL|String|slice|split|trim|at|replace|replaceAll|concat|filter|map|find|get|toString|toLowerCase)$/u;
const CHECKS = /^(?:includes|has|hasOwn|test)$/u;

const callName = (call) => {
  const { expression } = call;
  if (ts.isIdentifier(expression)) return expression.text;
  return ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
};

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const isArguments = (node) => /^process\.argv\b/u.test(node.getText());

function callCarries(node, is) {
  const name = callName(node);
  if (name === "parseArgs") return true;
  if (!CARRIES.test(name)) return false;
  const { expression } = node;
  const receiver = ts.isPropertyAccessExpression(expression) && is(expression.expression);
  return receiver || node.arguments.some(is);
}

// The parts of an expression whose value it still shows.
function parts(node) {
  if (ts.isBinaryExpression(node)) return [node.left, node.right];
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (ts.isTemplateExpression(node)) return node.templateSpans.map((span) => span.expression);
  if (ts.isArrayLiteralExpression(node)) return [...node.elements];
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.map((property) => property.initializer ?? property.name);
  }
  const wraps = ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node);
  return wraps || ts.isSpreadElement(node) ? [node.expression] : [];
}

function carries(node, tainted) {
  const is = (child) => child !== undefined && carries(child, tainted);
  if (ts.isIdentifier(node)) return tainted.has(node.text);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return isArguments(node) || is(node.expression);
  }
  return ts.isCallExpression(node) ? callCarries(node, is) : parts(node).some(is);
}

function boundNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : boundNames(element.name),
  );
}

// Names a person's value was compared with a list or a pattern: the check the rule asks for.
function checkedNames(file) {
  const checked = new Set();
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !CHECKS.test(callName(node))) return;
    for (const argument of node.arguments) {
      if (ts.isIdentifier(argument)) checked.add(argument.text);
    }
  });
  return checked;
}

function functionsByName(file) {
  const found = new Map();
  walk(file, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) found.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      if (ts.isArrowFunction(node.initializer)) found.set(node.name.text, node.initializer);
    }
  });
  return found;
}

function taintedNames(file) {
  const tainted = new Set();
  const checked = checkedNames(file);
  const functions = functionsByName(file);
  const add = (name) => {
    if (!checked.has(name)) tainted.add(name);
  };
  let size = -1;
  while (size !== tainted.size) {
    size = tainted.size;
    walk(file, (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (carries(node.initializer, tainted)) boundNames(node.name).forEach(add);
      } else if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left)) {
        const assigns = node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (assigns && carries(node.right, tainted)) add(node.left.text);
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = functions.get(node.expression.text);
        node.arguments.forEach((argument, index) => {
          const parameter = callee?.parameters[index];
          if (parameter && carries(argument, tainted)) boundNames(parameter.name).forEach(add);
        });
      }
    });
  }
  return tainted;
}

function sinkArguments(node) {
  const name = ts.isNewExpression(node) ? node.expression.getText() : callName(node);
  const args = [...(node.arguments ?? [])];
  if (PROCESS_CALLS.test(name)) return args;
  if (PATH_CALLS.test(name))
    return /^(?:cp|copyFile|rename|symlink)/u.test(name) ? args : [args[0]];
  if (ADDRESS_CALLS.test(name)) return [args[0]];
  if (QUERY_CALLS.test(name)) return [args[0]];
  return [];
}

export function uncheckedArguments(source, path = "script.mjs") {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const tainted = taintedNames(file);
  const findings = [];
  walk(file, (node) => {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
    if (!sinkArguments(node).some((arg) => arg !== undefined && carries(arg, tainted))) return;
    findings.push({
      line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      rule: "unchecked-argument",
      message: `a command-line value reaches ${node.expression.getText()} without a check`,
    });
  });
  return findings;
}

export function sonarCloudOnlyFindings(path, source) {
  if (/\.(?:ps1|psm1)$/iu.test(path)) {
    return [...powershellNegations(source), ...powershellComplexity(source)];
  }
  return /\.(?:[cm]?[jt]sx?)$/u.test(path) ? uncheckedArguments(source, path) : [];
}
