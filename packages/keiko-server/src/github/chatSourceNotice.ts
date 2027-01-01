import type { GitHubReviewLanguage } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { shouldUseGermanForSystemAnswer } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";

export function unreadGitHubPodNotice(
  language: GitHubReviewLanguage | undefined,
  question: string,
): string {
  const german =
    language === "de" || (language === undefined && shouldUseGermanForSystemAnswer(question));
  return german
    ? "Keiko hat den ausgewählten GitHub-Pod für diese Antwort nicht gelesen. Versuche es erneut oder prüfe die Verbindung unter Knowledge Pods."
    : "Keiko could not read the selected GitHub Pod for this answer. Try again or check the connection in Knowledge Pods.";
}

export function withGitHubPodNotice(notice: string | undefined, content: string): string {
  return notice === undefined ? content : `${notice}\n\n${content}`;
}

export function gitHubPodReadRule(notice: string | undefined): string | undefined {
  return notice === undefined
    ? undefined
    : "The selected GitHub Pod was not read in this turn. Attribute current claims only to sources actually read. Treat GitHub observations in older messages as prior information, never as a fresh GitHub check.";
}

export function withGitHubPodReadRule(system: string, notice: string | undefined): string {
  const rule = gitHubPodReadRule(notice);
  return rule === undefined ? system : `${system} ${rule}`;
}
