import { readFileSync, writeFileSync } from "node:fs";
import { URL } from "node:url";
import { isLabEntryPoint } from "../entry-point.mjs";
import ts from "typescript";

const modulePath = "./driver-modules.generated.mjs";

export function driverModuleSource(drivers) {
  const sources = [...new Set(Object.values(drivers).map((driver) => driver.source))].sort();
  const entries = sources.map((source) => {
    if (typeof source !== "string" || !/^(?:\.\.\/[a-z-]+\/|\.\/)[a-z-]+\.mjs$/u.test(source))
      throw new Error("unsupported installed driver module path");
    // The pattern above leaves no quote and no backslash, so the path needs no escaping.
    const literal = `"${source}"`;
    return `  ${literal}: () => import(${literal}),`;
  });
  return [
    "// Generated from plans.json by contracts/dispatch-source.mjs. Do not edit.",
    "export default {",
    ...entries,
    "};",
    "",
  ].join("\n");
}

// Keep the full shared execution code. From declarative lists and the driver map retain only
// the selected case, so registering another independent lab case cannot stale this binding.
function namedProperty(property) {
  if (!ts.isPropertyAssignment(property)) throw new Error("expected a direct lab property");
  if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    return property.name.text;
  throw new Error("expected a static lab key");
}

function uniqueProperty(object, name) {
  if (!ts.isObjectLiteralExpression(object)) throw new Error("expected a literal lab object");
  const found = object.properties.filter((item) => namedProperty(item) === name);
  if (found.length !== 1) throw new Error(`unbound or ambiguous dispatcher property ${name}`);
  return found[0];
}

function planSource(binding, id, driver, plans) {
  if (
    !ts.isPropertyAccessExpression(binding) ||
    binding.expression.getText() !== "releasePlans" ||
    binding.name.text !== "cases"
  )
    throw new Error("missing direct release plan binding");
  const selected = plans.filter((item) => item.id === id);
  if (selected.length !== 1 || selected[0].driver !== driver)
    throw new Error(`missing or ambiguous listing for ${id}`);
  return ["casePlans", selected[0]];
}

function arraySource(list, name, id) {
  const matching = [];
  for (const item of list.elements) {
    if (!ts.isStringLiteral(item) || !/^LAB-\d{4}$/u.test(item.text))
      throw new Error("unexpected nonliteral lab group");
    if (item.text === id) matching.push(item.text);
  }
  return matching.length ? [name, matching] : undefined;
}

function registeredDriver(initializer, driver, catalog) {
  return Object.hasOwn(catalog.drivers, driver)
    ? catalog.drivers[driver]
    : uniqueProperty(initializer, driver).getText();
}

function variableSource(statement, id, driver, catalog) {
  const { declarations, flags } = statement.declarationList;
  if (!(flags & ts.NodeFlags.Const) || declarations.length !== 1) return statement.getText();
  const { name, initializer } = declarations[0];
  if (!ts.isIdentifier(name) || !initializer) return statement.getText();
  if (name.text === "drivers") return ["drivers", registeredDriver(initializer, driver, catalog)];
  if (name.text === "casePlans")
    return driver === "native-folders"
      ? undefined
      : planSource(initializer, id, driver, catalog.cases);
  if (ts.isArrayLiteralExpression(initializer)) return arraySource(initializer, name.text, id);
  return statement.getText();
}

export function dispatchSource(tree, id, driver, catalog) {
  const parts = tree.statements.map((statement) => {
    if (ts.isVariableStatement(statement)) return variableSource(statement, id, driver, catalog);
    return statement.getText();
  });
  return JSON.stringify(parts.filter((part) => part !== undefined));
}

if (isLabEntryPoint(import.meta.url)) {
  const qualification = new URL("../qualification/", import.meta.url);
  const catalog = JSON.parse(readFileSync(new URL("plans.json", qualification), "utf8"));
  const target = new URL(modulePath, qualification);
  const expected = driverModuleSource(catalog.drivers);
  if (process.argv[2] === "--write" && process.argv.length === 3) writeFileSync(target, expected);
  else if (process.argv.length !== 2 || readFileSync(target, "utf8") !== expected)
    throw new Error("stale release-lab module registry; regenerate with --write");
}
