import type { ChatGitIndexOperation } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";

export interface ChatGitIndexIntent {
  readonly operation: ChatGitIndexOperation;
  readonly selection: string;
}

const ALL = new Set(["all", "all changes", "all changed files", "alle", "alle änderungen"]);

function exactSelection(value: string): string | undefined {
  return value !== "" && value === value.trim() ? value : undefined;
}

function englishIntent(text: string): ChatGitIndexIntent | undefined {
  const command = text.replace(/^(?:please |could you |can you )/iu, "");
  const end = command.indexOf(" ");
  if (end < 0) return undefined;
  const verb = command.slice(0, end).toLowerCase();
  const selection = exactSelection(command.slice(end + 1));
  if (selection === undefined || (verb !== "stage" && verb !== "unstage")) return undefined;
  return { operation: verb === "stage" ? "git.stage" : "git.unstage", selection };
}

function germanIntent(text: string): ChatGitIndexIntent | undefined {
  const command = text.replace(/^bitte /iu, "");
  const lower = command.toLowerCase();
  if (lower.startsWith("merke ") && lower.endsWith(" vor")) {
    const selection = exactSelection(command.slice("merke ".length, -" vor".length));
    return selection === undefined ? undefined : { operation: "git.stage", selection };
  }
  if (lower.startsWith("nimm ") && lower.endsWith(" zurück")) {
    const selection = exactSelection(command.slice("nimm ".length, -" zurück".length));
    return selection === undefined ? undefined : { operation: "git.unstage", selection };
  }
  return undefined;
}

export function chatGitIndexIntent(message: string): ChatGitIndexIntent | undefined {
  if (/[^\S ]/u.test(message)) return undefined;
  return englishIntent(message) ?? germanIntent(message);
}

export function matchesGitIndexSelection(
  intent: ChatGitIndexIntent,
  paths: readonly string[],
): boolean {
  if (paths.length === 1 && paths[0] === ".") return ALL.has(intent.selection.toLowerCase());
  if (ALL.has(intent.selection.toLowerCase()) || paths.length === 0) return false;
  if (paths.some((path) => path === "." || path.includes(", ") || path.includes("`"))) return false;
  return [paths.join(", "), paths.map((path) => `\`${path}\``).join(", ")].includes(
    intent.selection,
  );
}
