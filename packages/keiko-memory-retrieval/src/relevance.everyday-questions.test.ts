import { describe, expect, it } from "vitest";
import { sharedCodingInformativeWordCountInText } from "./relevance.js";

// Ordinary wordings that the topic rule must read without knowing them in advance. The owning
// cases for each reading are in relevance.test.ts.
const FACTS = { Go: "Go uses isolated sockets.", CI: "CI records every deployment." };

const NAMED = {
  Go: [
    "Is Go fast enough?",
    "Why Go?",
    "Welche Go-Version nutzen wir?",
    "What about Go: which version?",
    "Explain Go (briefly).",
    "How do we build Go services?",
    "Explain Go; then CI.",
    "Explain Go please.",
    "Can you tell me what Go does here?",
    "Wir haben uns für Go entschieden. Warum?",
    "Why do we use Go for backend services?",
    "Go was chosen last year. Why?",
    "Go hat bei uns welche Version?",
    "Explain Go and then CI.",
    "Could you explain Go, then summarize the trade-offs?",
    "Why did we choose Go?",
    "Why did we choose Go over Rust?",
    "Does Go support generics?",
    "Explain Go briefly.",
    "Explain Go to me.",
    "Go is slow here.",
    "Go ist hier langsam.",
    "Warum haben wir Go gewählt?",
    "Which Go version is pinned?",
    "Explain Go modules, CI and UI.",
    "In our repository, Go handles the backend.",
  ],
  CI: [
    "CI ist kontinuierliche Integration. Was haben wir dazu entschieden?",
    "CI bedeutet kontinuierliche Integration.",
    "CI is broken. What did we decide?",
    "CI is our build server.",
    "CI ist unser Build-Server.",
    "CI is a service we run.",
    "Could you explain CI, then summarize the trade-offs?",
    "Explain CI as well as UX.",
  ],
};
const OTHER_READING = {
  Go: [
    "Go to the settings page.",
    "Please go ahead.",
    "Go ahead and fix the tests.",
    "Go through the logs.",
    "Go, check the logs.",
    "Go back to the last commit.",
    "Go fix it.",
    "Our Go game has stones.",
    "Explain the rules of Go, the board game.",
    "Go ist unser Brettspiel.",
    "Rename the Go button.",
    "Go check the logs.",
    "Explain the Go board game.",
    "Explain Go, a board game.",
    "Go is our board game.",
    "We use Go for the launch button.",
    "Click Go.",
    "Go find it.",
    "The Go button is green.",
    "Go is our runtime toggle.",
  ],
  CI: [
    'CI means "continue immediately" here.',
    "Explain CI as a board game.",
    "Click CI.",
    " CI is the name of our button.",
  ],
};
describe.each(["Go", "CI"] as const)("everyday questions about %s", (name) => {
  it.each(NAMED[name])("reads the topic in: %s", (question) => {
    expect(sharedCodingInformativeWordCountInText(question, FACTS[name])).toBe(1);
  });

  it.each(OTHER_READING[name])("finds no topic in: %s", (question) => {
    expect(sharedCodingInformativeWordCountInText(question, FACTS[name])).toBe(0);
  });
});
