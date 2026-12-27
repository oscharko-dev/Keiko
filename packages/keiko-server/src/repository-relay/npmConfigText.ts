/**
 * npm's configuration text, read as npm's own ini reader reads it (#4885): a key or value in quotes
 * is unquoted, an unescaped `;` or `#` ends an unquoted one, and `${NAME}` in a key is replaced
 * from the environment. Read more loosely than npm, a setting would be missed that npm obeys.
 */
type Environment = Readonly<Record<string, string | undefined>>;

const ENV_REFERENCE = /\$\{([^${}?]+)(\?)?\}/gu;
const ESCAPABLE = String.raw`\;#`;

function isQuoted(value: string): boolean {
  return (
    (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
  );
}

// npm drops single quotes and reads what is left, or a double-quoted text, as JSON where it is JSON.
function unquoted(value: string): string {
  const text = value.startsWith("'") ? value.slice(1, -1) : value;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "string" ? parsed : text;
  } catch {
    // Not JSON: npm keeps the text as it stands.
    return text;
  }
}

function uncommented(value: string): string {
  let text = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    const next = value.charAt(index + 1);
    if (character === ";" || character === "#") break;
    if (character === "\\" && next !== "" && ESCAPABLE.includes(next)) {
      text += next;
      index += 1;
    } else {
      text += character;
    }
  }
  return text.trim();
}

function iniText(raw: string): string {
  const value = raw.trim();
  return value.length > 1 && isQuoted(value) ? unquoted(value) : uncommented(value);
}

/** `value` as an ini value that npm and `npmConfigEntries` read back unchanged. */
export function npmConfigText(value: string): string {
  const plain = value === value.trim() && !/[;#\\"'\r\n]/u.test(value);
  return plain ? value : JSON.stringify(value);
}

/** `value` with npm's `${NAME}` and `${NAME?}` replaced; undefined when a name is not known. */
export function npmEnvironmentText(value: string, env: Environment): string | undefined {
  const known = [...value.matchAll(ENV_REFERENCE)].every(
    ([, name = "", optional]) => env[name] !== undefined || optional !== undefined,
  );
  return known
    ? value.replace(ENV_REFERENCE, (_match, name: string) => env[name] ?? "")
    : undefined;
}

/**
 * Every `key=value` line in order, so a later one wins. A key with a name `env` does not have
 * keeps its placeholder, as in npm. Whoever reads the files bounds each of them; cut here, a merged
 * text would lose the settings at its end, and a private scope its registry.
 */
export function npmConfigEntries(
  npmrc: string,
  env: Environment = {},
): readonly (readonly [string, string])[] {
  return npmrc.split(/[\r\n]+/u).flatMap((line): (readonly [string, string])[] => {
    const text = line.trim();
    const separator = text.indexOf("=");
    if (separator <= 0 || text.startsWith(";") || text.startsWith("#")) return [];
    const key = iniText(text.slice(0, separator));
    return [[npmEnvironmentText(key, env) ?? key, iniText(text.slice(separator + 1))]];
  });
}
