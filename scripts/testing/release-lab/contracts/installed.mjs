import ts from "typescript";

const ASSERTION = /^(?:check|requireProof|mustReject|assert[A-Z]\w*)$/u;

function unwrap(expression) {
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression)
  )
    return unwrap(expression.expression);
  return expression;
}

function bindsName(binding, name) {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((element) => element.name && bindsName(element.name, name));
}

function declaresName(list, name) {
  return list.declarations.some((declaration) => bindsName(declaration.name, name));
}

// A parameter, loop variable or caught error of this name is a run-time value.
function shadows(scope, name) {
  if (ts.isFunctionLike(scope))
    return scope.parameters.some(({ name: item }) => bindsName(item, name));
  if (ts.isCatchClause(scope))
    return scope.variableDeclaration && bindsName(scope.variableDeclaration.name, name);
  const { initializer } = scope;
  return (
    ts.isIterationStatement(scope, false) &&
    initializer &&
    ts.isVariableDeclarationList(initializer) &&
    declaresName(initializer, name)
  );
}

// The clauses of one switch share their declarations.
function statementsOf(scope) {
  if (ts.isCaseBlock(scope)) return scope.clauses.flatMap((clause) => [...clause.statements]);
  return ts.isBlock(scope) || ts.isSourceFile(scope) ? scope.statements : undefined;
}

function declaredIn(statements, name) {
  return statements.find((statement) =>
    ts.isVariableStatement(statement)
      ? declaresName(statement.declarationList, name)
      : statement.name && ts.isIdentifier(statement.name) && statement.name.text === name,
  );
}

function constantInitializer(statement, name) {
  if (!ts.isVariableStatement(statement)) return;
  if (!(statement.declarationList.flags & ts.NodeFlags.Const)) return;
  return statement.declarationList.declarations.find(
    (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
  )?.initializer;
}

// The nearest declaration decides. A function body runs later, so it also sees later module constants.
function nearestDeclaration(value) {
  let deferred = false;
  for (let scope = value.parent; scope; scope = scope.parent) {
    if (shadows(scope, value.text)) return;
    if (ts.isFunctionLike(scope)) deferred = true;
    const statements = statementsOf(scope);
    const statement = statements && declaredIn(statements, value.text);
    if (statement) return deferred || statement.end < value.pos ? statement : undefined;
  }
}

// A name that a parameter or a local declaration binds is not the module's function or import.
function boundLocally(identifier) {
  const name = identifier.text;
  for (let scope = identifier.parent; !ts.isSourceFile(scope); scope = scope.parent) {
    const statements = statementsOf(scope);
    if (shadows(scope, name) || (statements && declaredIn(statements, name))) return true;
  }
  return false;
}

const usesCache = new WeakMap();

// `run({ seen })` hands the variable over under its own name.
const handsOver = ts.isShorthandPropertyAssignment;

// Every place in the file that names a variable, without property names and declarations.
function uses(tree, name) {
  if (!usesCache.has(tree)) {
    const names = new Map();
    const visit = (node) => {
      if (ts.isIdentifier(node) && (node.parent.name !== node || handsOver(node.parent)))
        names.set(node.text, [...(names.get(node.text) ?? []), node]);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    usesCache.set(tree, names);
  }
  return usesCache.get(tree).get(name) ?? [];
}

// An assertion and a loop only read their operand.
function onlyRead(node) {
  const { parent } = node;
  if (ts.isForOfStatement(parent)) return parent.expression === node;
  return ts.isCallExpression(parent) && /^expect\b/u.test(parent.expression.getText());
}

// A const list or object still changes when other code gets hold of it.
function mayChange(value, initializer) {
  if (ts.isAsExpression(initializer) && initializer.type.getText() === "const") return false;
  const literal = unwrap(initializer);
  if (!ts.isArrayLiteralExpression(literal) && !ts.isObjectLiteralExpression(literal)) return false;
  return !uses(value.getSourceFile(), value.text).every(onlyRead);
}

// Only resolve immutable bindings. Unknown values stay dynamic.
function resolveLocal(expression) {
  const value = unwrap(expression);
  if (!ts.isIdentifier(value)) return value;
  const statement = nearestDeclaration(value);
  const initializer = statement && constantInitializer(statement, value.text);
  return !initializer || mayChange(value, initializer) ? value : resolveLocal(initializer);
}

const UNARY = new Set([
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.PlusToken,
]);

const FIXED_NAMES = new Set(["undefined", "NaN", "Infinity"]);

// A call such as `Boolean(1)` counts as an observation, because its function is not followed.
// Any other expression that reads nothing at run time has the same result in every installed application.
function isConstant(expression) {
  const value = resolveLocal(expression);
  if (ts.isLiteralExpression(value) || ts.isVoidExpression(value)) return true;
  if (ts.isIdentifier(value)) return FIXED_NAMES.has(value.text);
  if (ts.isPrefixUnaryExpression(value))
    return UNARY.has(value.operator) && isConstant(value.operand);
  return constantParts(value)?.every(isConstant) ?? KEYWORDS.has(value.kind);
}

const KEYWORDS = new Set([
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
]);

// The operands of a composed expression. A spread and a shorthand name their value differently.
function constantParts(value) {
  if (ts.isTemplateExpression(value)) return value.templateSpans.map((span) => span.expression);
  if (ts.isArrayLiteralExpression(value)) return [...value.elements];
  if (ts.isObjectLiteralExpression(value))
    return value.properties.map((property) =>
      ts.isPropertyAssignment(property)
        ? property.initializer
        : (property.expression ?? property.name),
    );
  if (ts.isBinaryExpression(value)) return [value.left, value.right];
  if (ts.isConditionalExpression(value)) return [value.condition, value.whenTrue, value.whenFalse];
}

// Objects, functions and type names are truthy whatever they hold.
function alwaysTruthy(value) {
  if (ts.isTemplateExpression(value))
    return [value.head, ...value.templateSpans.map((span) => span.literal)].some(
      (part) => part.text.length > 0,
    );
  return [
    ts.isArrayLiteralExpression,
    ts.isObjectLiteralExpression,
    ts.isArrowFunction,
    ts.isFunctionExpression,
    ts.isClassExpression,
    ts.isNewExpression,
    ts.isTypeOfExpression,
  ].some((applies) => applies(value));
}

const COMPARISONS = new Map([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, (left, right) => left === right],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, (left, right) => left !== right],
]);

function primitiveText(expression) {
  const value = resolveLocal(expression);
  if (ts.isNumericLiteral(value)) return Number(value.text);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

// `false && x` is false and `true || x` is true whatever `x` is.
function binaryTruth({ left, right, operatorToken: { kind } }) {
  const compare = COMPARISONS.get(kind);
  if (compare) {
    const sides = [primitiveText(left), primitiveText(right)];
    return sides.includes(undefined) ? undefined : compare(...sides);
  }
  const decides = {
    [ts.SyntaxKind.AmpersandAmpersandToken]: false,
    [ts.SyntaxKind.BarBarToken]: true,
  }[kind];
  if (decides === undefined) return;
  const truths = [literalTruth(left), literalTruth(right)];
  if (truths.includes(decides)) return decides;
  return truths.includes(undefined) ? undefined : !decides;
}

// The truth of a value that its own text decides.
function writtenTruth(value) {
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword)
    return false;
  if (ts.isVoidExpression(value) || (ts.isIdentifier(value) && value.text === "undefined"))
    return false;
  if (ts.isStringLiteralLike(value)) return value.text.length > 0;
  if (ts.isNumericLiteral(value)) return Number(value.text) !== 0;
  return alwaysTruthy(value) ? true : undefined;
}

function literalTruth(expression) {
  const value = resolveLocal(expression);
  if (ts.isBinaryExpression(value)) return binaryTruth(value);
  if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = literalTruth(value.operand);
    return operand === undefined ? undefined : !operand;
  }
  return writtenTruth(value);
}

const CONDITIONAL = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

// The one part of a conditional expression that runs on every path. A default of a destructured
// name runs only when the value is missing.
function certainPart(node) {
  if (ts.isBindingElement(node)) return node.name;
  if (ts.isConditionalExpression(node)) return node.condition;
  if (ts.isBinaryExpression(node) && CONDITIONAL.has(node.operatorToken.kind)) return node.left;
  return ts.isOptionalChain(node) ? node.expression : undefined;
}

function staticIterableIsEmpty(node) {
  if (!ts.isForOfStatement(node)) return false;
  const expression = resolveLocal(node.expression);
  return (
    (ts.isArrayLiteralExpression(expression) && expression.elements.length === 0) ||
    (ts.isStringLiteralLike(expression) && expression.text.length === 0)
  );
}

function neverIterates(node) {
  if (staticIterableIsEmpty(node)) return true;
  const condition = ts.isForStatement(node)
    ? node.condition
    : ts.isWhileStatement(node)
      ? node.expression
      : undefined;
  return condition && literalTruth(condition) === false;
}

function propagatesFailure(block) {
  const statements = block.statements;
  const last = statements.at(-1);
  return (
    last &&
    ts.isThrowStatement(last) &&
    statements
      .slice(0, -1)
      .every(
        (statement) => ts.isExpressionStatement(statement) || ts.isVariableStatement(statement),
      )
  );
}

function catchesJump(parent, jump) {
  if (jump.label) return ts.isLabeledStatement(parent) && parent.label.text === jump.label.text;
  return (
    ts.isIterationStatement(parent, false) ||
    (ts.isBreakStatement(jump) && ts.isSwitchStatement(parent))
  );
}

function escapesFinally(node, block) {
  if (ts.isReturnStatement(node)) return true;
  if (!ts.isBreakStatement(node) && !ts.isContinueStatement(node))
    return visitCleanup(node, (child) => escapesFinally(child, block));
  for (let parent = node.parent; parent !== block; parent = parent.parent)
    if (catchesJump(parent, node)) return false;
  return true;
}

function visitCleanup(node, visit) {
  if (ts.isFunctionLike(node) || neverIterates(node)) return;
  if (ts.isIfStatement(node)) return visitIf(node, visit);
  return visitStatements(node, visit);
}

function visitTry(node, visit) {
  const cleanup = node.finallyBlock;
  if (cleanup && escapesFinally(cleanup, cleanup)) return visit(cleanup);
  const handler = node.catchClause?.block;
  if ((!handler || propagatesFailure(handler)) && visit(node.tryBlock)) return true;
  if (cleanup) return visit(cleanup);
}

function calledMember(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  )
    return expression.argumentExpression.text;
}

// The lab collects its arms with `allSettled` and judges the outcomes. Unread outcomes judge nothing.
function discarded(node) {
  const { parent } = node;
  if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))
    return discarded(parent);
  return ts.isExpressionStatement(parent) || ts.isVoidExpression(parent);
}

// A rejection that a handler or an unread `allSettled` receives never reaches the case.
function caughtPromise(node) {
  if (!ts.isCallExpression(node)) return false;
  const name = calledMember(node.expression);
  if (name === "then") return node.arguments.length > 1;
  if (name === "allSettled")
    return node.expression.expression.getText() === "Promise" && discarded(node);
  return name === "catch";
}

function visitIf(node, visit) {
  const condition = literalTruth(node.expression);
  if (condition === true) return visit(node.thenStatement);
  if (condition === false) return node.elseStatement ? visit(node.elseStatement) : undefined;
  return ts.forEachChild(node, visit);
}

function ifAlwaysExits({ expression, thenStatement, elseStatement }) {
  const condition = literalTruth(expression);
  const other = Boolean(elseStatement && alwaysExits(elseStatement));
  if (condition === undefined) return other && alwaysExits(thenStatement);
  return condition ? alwaysExits(thenStatement) : other;
}

function jumps(node) {
  if (ts.isFunctionLike(node)) return false;
  if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return true;
  return Boolean(ts.forEachChild(node, jumps));
}

function tryAlwaysExits({ tryBlock, catchClause, finallyBlock }) {
  if (finallyBlock && alwaysExits(finallyBlock)) return true;
  return alwaysExits(tryBlock) && (!catchClause || alwaysExits(catchClause.block));
}

// Without a jump every clause falls through to the last one or leaves on its own.
function switchAlwaysExits({ caseBlock }) {
  const last = caseBlock.clauses.at(-1);
  return (
    caseBlock.clauses.some(ts.isDefaultClause) &&
    !jumps(caseBlock) &&
    last.statements.some(alwaysExits)
  );
}

function endless(node) {
  if (ts.isWhileStatement(node)) return literalTruth(node.expression) === true;
  return ts.isForStatement(node) && (!node.condition || literalTruth(node.condition) === true);
}

function loopAlwaysExits(node) {
  if (jumps(node.statement)) return false;
  return endless(node) || (ts.isDoStatement(node) && alwaysExits(node.statement));
}

// A jump inside a loop, switch or label may only leave that construct, so it does not count there.
const EXITS = [
  [ts.isBlock, ({ statements }) => statements.some(alwaysExits)],
  [ts.isIfStatement, ifAlwaysExits],
  [ts.isTryStatement, tryAlwaysExits],
  [ts.isSwitchStatement, switchAlwaysExits],
  [ts.isLabeledStatement, ({ statement }) => !jumps(statement) && alwaysExits(statement)],
  [(node) => ts.isIterationStatement(node, false), loopAlwaysExits],
  [ts.isReturnStatement, () => true],
  [ts.isThrowStatement, () => true],
  [ts.isBreakStatement, () => true],
  [ts.isContinueStatement, () => true],
];

// True when nothing after this statement in the same block can run.
export function alwaysExits(statement) {
  const rule = EXITS.find(([applies]) => applies(statement));
  return rule !== undefined && rule[1](statement);
}

function visitBlock(node, visit) {
  for (const statement of node.statements) {
    if (visit(statement)) return true;
    if (alwaysExits(statement)) return;
  }
}

function visitStatements(node, visit) {
  return ts.isBlock(node) || ts.isCaseOrDefaultClause(node)
    ? visitBlock(node, visit)
    : ts.forEachChild(node, visit);
}

// Do not count a function that was merely declared or code after an unconditional exit.
function visitReachable(node, visit) {
  if (ts.isFunctionLike(node) || neverIterates(node) || caughtPromise(node)) return;
  const part = certainPart(node);
  if (part) return visit(part);
  if (ts.isTryStatement(node)) return visitTry(node, visit);
  if (ts.isIfStatement(node)) return visitIf(node, visit);
  return visitStatements(node, visit);
}

// An imported assertion keeps its rules under another local name.
function vacuousCheck(call) {
  const local = call.expression.getText();
  const name = importedAssertions(call.getSourceFile()).get(local)?.name ?? local;
  if (name !== "check" && name !== "requireProof") return false;
  const [condition] = call.arguments;
  return !condition || literalTruth(condition) !== undefined || isConstant(condition);
}

function observed(expression) {
  if (!expression) return false;
  const value = resolveLocal(expression);
  if (ts.isArrayLiteralExpression(value)) return value.elements.some(observed);
  if (ts.isObjectLiteralExpression(value))
    return value.properties.some(
      (property) => !ts.isPropertyAssignment(property) || observed(property.initializer),
    );
  return !isConstant(value) && literalTruth(value) !== false;
}

// Prettier wraps a long chain, so `expect` and `.poll` can stand on two lines.
function compactText(node) {
  return node.getText().replaceAll(/\s/gu, "");
}

// `expect([200, 204]).toContain(status)` observes its matcher argument. `expect.any(...)` does not.
function observedArgument(argument) {
  return !compactText(argument).startsWith("expect.") && observed(argument);
}

// What a callback can return. A return of a nested function is not its own.
function returned(body) {
  if (!ts.isBlock(body)) return [body];
  const values = [];
  const visit = (node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) values.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return values;
}

// `expect.poll` judges what its callback returns, so a callback of constants observes nothing.
function polled(expression) {
  const value = expression && resolveLocal(expression);
  const callback = value && ts.isIdentifier(value) ? nearestDeclaration(value) : value;
  const isLocal = [ts.isArrowFunction, ts.isFunctionExpression, ts.isFunctionDeclaration];
  if (callback && isLocal.some((applies) => applies(callback)))
    return returned(callback.body).some(observed);
  return observed(expression);
}

const RECEIVERS = new Map([
  ["expect", observed],
  ["expect.soft", observed],
  ["expect.poll", polled],
]);

function matcher(node) {
  if (!ts.isPropertyAccessExpression(node) || !/^to[A-Z]/u.test(node.name.text)) return false;
  let receiver = node.expression;
  while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
  if (!ts.isCallExpression(receiver)) return false;
  const judges = RECEIVERS.get(compactText(receiver.expression));
  return (
    judges !== undefined &&
    (judges(receiver.arguments[0]) || (node.parent.arguments ?? []).some(observedArgument))
  );
}

export function hasAssertion(node) {
  if (ts.isCallExpression(node) && matcher(node.expression)) return true;
  return visitReachable(node, hasAssertion);
}

function throwsFailure(node) {
  if (ts.isThrowStatement(node)) return true;
  if (ts.isTryStatement(node) && throwsFromHandler(node)) return true;
  return visitReachable(node, throwsFailure);
}

function throwsFromHandler(node) {
  const cleanup = node.finallyBlock;
  if (!node.catchClause || (cleanup && escapesFinally(cleanup, cleanup))) return false;
  // Any call may throw, including one of a parameter.
  const attempts = callsOf(node.tryBlock, () => false);
  const hasAttempt = attempts.size > 0 || throwsFailure(node.tryBlock);
  return hasAttempt && throwsFailure(node.catchClause.block);
}

// The name of a call that can prove something, unless a local binding hides it.
function calledName(node, hidden) {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
  if (vacuousCheck(node) || hidden(node.expression)) return;
  return node.expression.text;
}

function callsOf(body, hidden = boundLocally) {
  const calls = new Set();
  function visit(node) {
    const name = calledName(node, hidden);
    if (name) calls.add(name);
    visitReachable(node, visit);
  }
  visit(body);
  return calls;
}

// A matcher counts like a call of this name. No function can have it.
const MATCHER = "expect matcher";

// What an expression surely runs.
function ranBy(expression) {
  const ran = new Set();
  function visit(node) {
    if (ts.isClassLike(node)) return;
    const name = calledName(node, boundLocally);
    if (name) ran.add(name);
    if (ts.isCallExpression(node) && matcher(node.expression)) ran.add(MATCHER);
    visitReachable(node, visit);
  }
  if (expression) visit(expression);
  return ran;
}

// One rule decides which calls are certain to run. The flow of a statement holds the calls that
// surely ran when it completes (`next`, undefined when it never does) and at each return or jump
// out of it (`exits`). Where paths meet, only the calls of every path stay. A path that throws
// fails the case and needs no call. A condition, loop or clause the checker cannot read may go
// either way.
const through = (...expressions) => ({
  next: new Set(expressions.flatMap((expression) => [...ranBy(expression)])),
  exits: [],
});

function meet(paths) {
  const [first, ...others] = paths.filter((path) => path !== undefined);
  return first && new Set([...first].filter((name) => others.every((path) => path.has(name))));
}

function after(ran, { next, exits }) {
  const add = (path) => new Set([...ran, ...path]);
  return {
    next: next && add(next),
    exits: exits.map(({ jump, path }) => ({ jump, path: add(path) })),
  };
}

function anyOf(flows) {
  return { next: meet(flows.map(({ next }) => next)), exits: flows.flatMap(({ exits }) => exits) };
}

function sequence(statements) {
  let next = new Set();
  const exits = [];
  for (const statement of statements) {
    const step = after(next, flowOf(statement));
    exits.push(...step.exits);
    next = step.next;
    if (!next) break;
  }
  return { next, exits };
}

// The jumps that end inside a loop, switch or label lead to the statement behind it.
function land(construct, { next, exits }) {
  const caught = ({ jump }) => !ts.isReturnStatement(jump) && catchesJump(construct, jump);
  const paths = exits.filter(caught).map(({ path }) => path);
  return { next: meet([next, ...paths]), exits: exits.filter((exit) => !caught(exit)) };
}

function leave(jump) {
  return { next: undefined, exits: [{ jump, path: ranBy(jump.expression) }] };
}

function ifFlow({ expression, thenStatement, elseStatement }) {
  const condition = literalTruth(expression);
  const sides = [];
  if (condition !== false) sides.push(flowOf(thenStatement));
  if (condition !== true) sides.push(elseStatement ? flowOf(elseStatement) : through());
  return after(ranBy(expression), anyOf(sides));
}

function surelyIterates(node) {
  if (ts.isDoStatement(node)) return true;
  if (!ts.isForOfStatement(node)) return endless(node);
  const rows = resolveLocal(node.expression);
  return ts.isArrayLiteralExpression(rows) && rows.elements.some((row) => !ts.isSpreadElement(row));
}

function loopHead(node) {
  if (ts.isDoStatement(node)) return through();
  return ts.isForStatement(node)
    ? through(node.initializer, node.condition)
    : through(node.expression);
}

// A continue may also name the loop's own label.
function startsAnotherRound(construct, jump) {
  if (!ts.isContinueStatement(jump)) return false;
  if (catchesJump(construct, jump)) return true;
  return ts.isLabeledStatement(construct.parent) && startsAnotherRound(construct.parent, jump);
}

function loopFlow(node) {
  const head = loopHead(node);
  const { next, exits } = flowOf(node.statement);
  // Only a break leads behind an endless loop.
  const leaving = {
    next: undefined,
    exits: exits.filter(({ jump }) => !startsAnotherRound(node, jump)),
  };
  const loop = land(node, endless(node) ? leaving : { next, exits });
  return after(head.next, surelyIterates(node) ? loop : anyOf([loop, through()]));
}

function switchFlow(node) {
  const { clauses } = node.caseBlock;
  const entries = clauses.map((_, index) =>
    sequence(clauses.slice(index).flatMap((clause) => [...clause.statements])),
  );
  if (!clauses.some(ts.isDefaultClause)) entries.push(through());
  return after(ranBy(node.expression), land(node, anyOf(entries)));
}

// A failure of the block leads into the handler, so a handler that goes on is a path of its own. So
// is a jump out of the cleanup, which drops the failure.
function tryFlow({ tryBlock, catchClause, finallyBlock }) {
  const blocks = catchClause ? [tryBlock, catchClause.block] : [tryBlock];
  const work = anyOf(blocks.map(flowOf));
  if (!finallyBlock) return work;
  const cleanup = flowOf(finallyBlock);
  if (!cleanup.next) return cleanup;
  const { next, exits } = after(cleanup.next, work);
  return { next, exits: [...exits, ...cleanup.exits] };
}

const FLOWS = [
  [ts.isBlock, ({ statements }) => sequence(statements)],
  [ts.isIfStatement, ifFlow],
  [ts.isTryStatement, tryFlow],
  [ts.isSwitchStatement, switchFlow],
  [ts.isLabeledStatement, (node) => land(node, flowOf(node.statement))],
  [(node) => ts.isIterationStatement(node, false), loopFlow],
  [ts.isThrowStatement, () => ({ next: undefined, exits: [] })],
  [ts.isReturnStatement, leave],
  [ts.isBreakStatement, leave],
  [ts.isContinueStatement, leave],
];

function flowOf(statement) {
  const rule = FLOWS.find(([applies]) => applies(statement));
  return rule ? rule[1](statement) : through(statement);
}

// The calls on every path that leaves the function without a failure. `undefined` when it always
// throws: calling it is then a throw, not an assertion.
function certainCalls(body) {
  const { next, exits } = flowOf(body);
  return meet([next, ...exits.map(({ path }) => path)]);
}

const declarationCache = new WeakMap();

function declarations(tree) {
  if (declarationCache.has(tree)) return declarationCache.get(tree);
  const functions = new Map();
  for (const statement of tree.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.body || !statement.name) continue;
    const name = statement.name.text;
    if (functions.has(name)) throw new Error(`ambiguous lab function ${name}`);
    const exported = statement.modifiers?.some((part) => part.kind === ts.SyntaxKind.ExportKeyword);
    functions.set(name, {
      exported,
      body: statement.body,
      calls: callsOf(statement.body),
      certain: certainCalls(statement.body),
      throws: throwsFailure(statement.body),
    });
  }
  declarationCache.set(tree, functions);
  return functions;
}

function reachable(functions, entry, blocked, edges = "calls") {
  const calls = new Set([entry]);
  for (const name of calls) {
    for (const called of functions.get(name)?.[edges] ?? [])
      if (called !== blocked) calls.add(called);
  }
  return calls;
}

function invoked(functions, entry, title, runner) {
  const entries = runner ? declarations(runner.tree) : functions;
  if (!entries.get(entry)?.exported) return false;
  const called = reachable(entries, entry);
  if (!runner) return called.has(title);
  for (const name of runner.imports) {
    if (called.has(name) && functions.get(name)?.exported && reachable(functions, name).has(title))
      return true;
  }
  return false;
}

function namedRuntimeBindings(statement) {
  if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) return [];
  const bindings = statement.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
}

function importedAssertions(tree) {
  const names = new Map();
  for (const statement of tree.statements) {
    for (const element of namedRuntimeBindings(statement)) {
      const imported = element.propertyName ?? element.name;
      if (!element.isTypeOnly && ASSERTION.test(imported.text))
        names.set(element.name.text, {
          source: statement.moduleSpecifier.text,
          name: imported.text,
        });
    }
  }
  return names;
}

// `if (problem) refuse(problem)` is a throw under a condition when `refuse` always throws.
function refuses(functions, body) {
  return [...(body?.calls ?? [])].some((name) => {
    const called = functions.get(name);
    return called !== undefined && called.certain === undefined;
  });
}

export function exportedAssertion(tree, name, context) {
  const functions = declarations(tree);
  if (!functions.get(name)?.exported) return false;
  const calls = [...reachable(functions, name, undefined, "certain")];
  const failsLocally = calls.some((called) => {
    const body = functions.get(called);
    return (
      body?.throws || refuses(functions, body) || (context.matchers && body?.certain?.has(MATCHER))
    );
  });
  verifyImportedAssertions(reachable(functions, name), functions, tree, tree.fileName, context);
  const failsThroughImport = callsImportedAssertion(calls, functions, tree);
  return failsLocally || failsThroughImport;
}

// Function cases must be exported, reachable from the named instrument and exercise a real
// assertion. Inspect the AST without importing the module or starting an installed application.
export function installedBinding(reference, tree, runner, companion, context) {
  const { entry, title, path } = reference;
  const functions = declarations(tree);
  const selected = functions.get(title);
  if (!selected?.exported || entry === title)
    throw new Error(`missing installed lab entry or exported function in ${path}`);
  if (!invoked(functions, entry, title, runner))
    throw new Error(`unreachable lab function ${entry} → ${title}`);
  const assertions = [...reachable(functions, title, companion, "certain")];
  const observed =
    context.matchers && assertions.some((name) => functions.get(name)?.certain?.has(MATCHER));
  verifyImportedAssertions(reachable(functions, title, companion), functions, tree, path, context);
  if (runner) {
    const entries = declarations(runner.tree);
    verifyImportedAssertions(reachable(entries, entry), entries, runner.tree, runner.path, context);
  }
  const imported = callsImportedAssertion(assertions, functions, tree);
  if (!observed && !imported) throw new Error(`no installed assertion in ${title}`);
  return selected.body;
}

function callsImportedAssertion(names, functions, tree) {
  const imported = importedAssertions(tree);
  return names.some((name) => imported.has(name) && !functions.has(name));
}

// Every assertion that can run is reviewed, whether or not it is certain to.
function verifyImportedAssertions(names, functions, tree, path, { verify }) {
  const imported = importedAssertions(tree);
  for (const name of names)
    if (imported.has(name) && !functions.has(name)) verify(path, imported.get(name));
}
