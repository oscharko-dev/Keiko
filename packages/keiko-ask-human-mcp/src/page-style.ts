import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REFERENCE_STYLES = [
  "keiko-tokens.css",
  "keiko-semantic-tokens.css",
  "surface-tokens.css",
  "surface-tokens-states.css",
  "components.css",
] as const;

const layout = `
html { color-scheme: dark; }
body { margin: 0; background: var(--bg); color: var(--text-primary);
  font: var(--weight-regular) var(--text-body)/var(--leading-normal) var(--font-ui); }
main { box-sizing: border-box; max-inline-size: var(--measure-form); margin-inline: auto;
  padding: var(--space-9) var(--space-6); }
article { background: var(--card-surface); border: var(--stroke) solid var(--card-border);
  border-radius: var(--radius-surface); padding: var(--space-8); box-shadow: var(--card-shadow); }
.c-msg { align-items: center; margin-block: var(--space-5); }
h1 { font-size: var(--text-title); font-weight: var(--weight-semibold); margin: 0 0 var(--space-7); }
h2 { font-size: var(--text-heading); font-weight: var(--weight-semibold); margin: var(--space-4) 0; }
dl, p { margin-block: var(--space-5); }
dt, label, summary { font-weight: var(--weight-medium); }
dd { margin: var(--space-2) 0 var(--space-5); color: var(--text-secondary); }
.plain { white-space: pre-wrap; overflow-wrap: anywhere; }
.metadata { color: var(--text-secondary); font-size: var(--text-body-sm); }
label { display: block; margin-block: var(--space-5) var(--space-3); }
input, textarea, button { box-sizing: border-box; }
.c-field { min-block-size: var(--control-height); }
.c-field, .c-btn:not(.c-btn--primary) { border-color: var(--control-edge); }
.c-field:focus-visible, .c-btn:focus-visible, summary:focus-visible {
  outline: var(--focus-width) solid var(--control-focus); outline-offset: var(--control-offset); }
summary { cursor: pointer; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-4); margin-block-start: var(--space-7); }
.c-btn { block-size: auto; min-block-size: var(--control-height); max-inline-size: 100%;
  padding-block: var(--space-3); text-align: start; white-space: normal; }
.c-btn:not(.c-btn--primary):hover, summary:hover {
  background: var(--control-hover); border-color: var(--text-primary); }
@media (pointer: coarse) {
  .c-field, summary, .c-btn { min-block-size: var(--target-touch); }
}
@media (forced-colors: active) {
  .c-field:focus-visible, .c-btn:focus-visible, summary:focus-visible {
    outline-color: Highlight;
  }
}
`;

function designStyle(name: (typeof REFERENCE_STYLES)[number]): string {
  const directory = dirname(fileURLToPath(import.meta.url));
  try {
    return readFileSync(join(directory, "design-system", name), "utf8");
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
    return readFileSync(join(directory, "..", "..", "..", "design-system", name), "utf8");
  }
}

function requiredRule(css: string, match: RegExp, name: string): string {
  const rule = match.exec(css)?.[0];
  if (rule === undefined) throw new Error(`Missing the Ask Human ${name} design tokens.`);
  return rule;
}

export function readPageStyle(): string {
  const [primitives, semantics, surface, states, components] = REFERENCE_STYLES.map((name) =>
    designStyle(name).replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
  );
  const css = primitives ?? "";
  const lightSelector = '[data-theme="light"]';
  const contrastSelector = '[data-hc="more"][data-theme="light"]';
  const light = requiredRule(css, /^\[data-theme="light"\] \{[\s\S]*?^\}/mu, "light theme");
  const contrast = requiredRule(
    css,
    /^\[data-hc="more"\]\[data-theme="light"\] \{[\s\S]*?^\}/mu,
    "light high contrast",
  );
  const sizes = requiredRule(surface ?? "", /^:root \{[\s\S]*?^\}/mu, "form sizing");
  if (!sizes.includes("--measure-form:")) throw new Error("Missing the Ask Human form measure.");
  const controls = requiredRule(states ?? "", /^:root \{[\s\S]*?^\}/mu, "control states");
  return `${css}\n${semantics ?? ""}\n${sizes}\n${controls}\n${components ?? ""}\n${layout}
@media (prefers-color-scheme: light) { ${light.replace(lightSelector, ":root")} }
@media (prefers-color-scheme: light) and (prefers-contrast: more) { ${contrast.replace(contrastSelector, ":root")} }`;
}
