import type { ChatGitIndexOperation } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";

export interface ChatGitIndexIntent {
  readonly operation: ChatGitIndexOperation;
  readonly selection: string;
}

const ENGLISH = /^(?:(?:please|could you|can you)\s+)?(stage|unstage)\s+(.+)$/iu;
const GERMAN = /^(?:bitte\s+)?(merke|nimm)\s+(.+)\s+(vor|zurück)$/iu;
const ALL = new Set(["all", "all changes", "all changed files", "alle", "alle änderungen"]);

function englishIntent(text: string): ChatGitIndexIntent | undefined {
  const english = ENGLISH.exec(text);
  return english?.[2] === undefined
    ? undefined
    : {
        operation: english[1]?.toLowerCase() === "stage" ? "git.stage" : "git.unstage",
        selection: english[2],
      };
}

function germanIntent(text: string): ChatGitIndexIntent | undefined {
  const german = GERMAN.exec(text);
  if (german?.[2] === undefined) return undefined;
  const verb = german[1]?.toLowerCase();
  const suffix = german[3]?.toLowerCase();
  if (verb === "merke" && suffix === "vor") return { operation: "git.stage", selection: german[2] };
  return verb === "nimm" && suffix === "zurück"
    ? { operation: "git.unstage", selection: german[2] }
    : undefined;
}

export function chatGitIndexIntent(message: string): ChatGitIndexIntent | undefined {
  const text = message.trim().replace(/[.!?]$/u, "");
  return englishIntent(text) ?? germanIntent(text);
}

export function matchesGitIndexSelection(
  intent: ChatGitIndexIntent,
  paths: readonly string[],
): boolean {
  if (paths.length === 1 && paths[0] === ".") return ALL.has(intent.selection.toLowerCase());
  if (ALL.has(intent.selection.toLowerCase())) return false;
  return [paths.join(", "), paths.map((path) => `\`${path}\``).join(", ")].includes(
    intent.selection,
  );
}
