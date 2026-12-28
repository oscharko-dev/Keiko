/** Keiko's verified projection in the run's protected configuration directory. */
export const OPENCODE_REPOSITORY_INSTRUCTIONS_COPY_NAME = "keiko-repository-instructions.md";

/**
 * OpenCode stores session instruction entries before it builds a model step. Its prompt hook runs
 * for normal inputs, commands that submit a prompt, and the inputs that start or resume subagents.
 * Keep the file outside OpenCode's automatic discovery so each step uses one instruction source.
 */
export function repositoryInstructionSource(): string {
  return `
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const prefix = "keiko-repository-instructions-";
// Upstream InstructionEntry.MaxValueBytes measures bytes in the JSON string, including escaping.
const maxEntryBytes = 256 * 1024;

${instructionValuesSource()}
async function repositoryInstructionCopy() {
  const directory = process.env.OPENCODE_CONFIG_DIR;
  if (!directory) throw new Error("The runtime instruction directory is unavailable.");
  try {
    return await readFile(join(directory, ${JSON.stringify(OPENCODE_REPOSITORY_INSTRUCTIONS_COPY_NAME)}), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error("The runtime could not read the repository instructions.");
  }
}

async function bindRepositoryInstructions(ctx, sessionID) {
  const values = instructionValues(await repositoryInstructionCopy());
  const entry = ctx.session.instructions.entry;
  try {
    const previous = new Map((await entry.list({ sessionID }))
      .filter(({ key }) => key.startsWith(prefix))
      .map(({ key, value }) => [key, value]));
    for (const [index, value] of values.entries()) {
      const key = prefix + String(index).padStart(3, "0");
      if (previous.get(key) !== value) await entry.put({ sessionID, key, value });
      previous.delete(key);
    }
    for (const key of previous.keys()) await entry.remove({ sessionID, key });
  } catch {
    throw new Error("The runtime could not attach the repository instructions.");
  }
}
`;
}

function instructionValuesSource(): string {
  return `
function instructionValues(text) {
  if (text === undefined) return [];
  if (Buffer.byteLength(JSON.stringify(text), "utf8") <= maxEntryBytes) return [text];
  const values = [];
  let start = 0;
  let index = 0;
  let bytes = 2; // The surrounding JSON quotes.
  for (const point of text) {
    const size = Buffer.byteLength(JSON.stringify(point), "utf8") - 2;
    if (bytes + size > maxEntryBytes) {
      values.push(text.slice(start, index));
      start = index;
      bytes = 2;
    }
    bytes += size;
    index += point.length;
  }
  values.push(text.slice(start));
  return values;
}
`;
}
