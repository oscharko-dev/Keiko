import { useLocale } from "@/lib/i18n";

// Repository actions are loaded with the Git window.
const REPOSITORY_EN_MESSAGES = {
  "gitClientWindow.remotes.impact":
    "GitHub detection is unavailable. The sync result is shown separately.",
  "gitClientWindow.ui.initializeIncomplete": "Repository initialization did not complete.",
  "gitClientWindow.ui.closeRepository": "Close repository",
  "gitClientWindow.ui.removeRepository": "Remove {name} from Keiko",
  "gitClientWindow.ui.repositoryUnavailableHelp":
    "Keiko cannot read where this folder is right now. Restore access to it, or remove the repository from this list.",
};

type RepositoryMessages = Readonly<Record<keyof typeof REPOSITORY_EN_MESSAGES, string>>;

export const REPOSITORY_DE_MESSAGES: RepositoryMessages = {
  "gitClientWindow.remotes.impact":
    "Die GitHub-Erkennung ist nicht verfügbar. Das Ergebnis der Synchronisierung steht separat.",
  "gitClientWindow.ui.initializeIncomplete":
    "Das Anlegen des Repositorys wurde nicht abgeschlossen.",
  "gitClientWindow.ui.closeRepository": "Repository schließen",
  "gitClientWindow.ui.removeRepository": "{name} aus Keiko entfernen",
  "gitClientWindow.ui.repositoryUnavailableHelp":
    "Keiko kann den Ort dieses Ordners gerade nicht lesen. Den Zugriff wiederherstellen oder das Repository aus dieser Liste entfernen.",
};

export function useRepositoryMessages(): RepositoryMessages {
  return useLocale() === "de" ? REPOSITORY_DE_MESSAGES : REPOSITORY_EN_MESSAGES;
}
