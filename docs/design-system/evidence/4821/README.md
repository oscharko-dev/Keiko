# Search model changes and Chat attachment notices

These Chromium captures use the shipped static UI, a loopback model fixture, and synthetic documents.
The browser journeys exercise the controls shown here.

| Decision | English | German |
| --- | --- | --- |
| Review the number of affected Pods and documents before changing the search model in Settings. | [Light](search-model-confirmation-light-en.png) | [Dark](search-model-confirmation-dark-de.png) |
| Review a changed connection for the same model in Gateway Setup. Cancel returns to Test & save and keeps the saved configuration. | [Light](gateway-setup-search-confirmation-light-en.png) | The same approval is required in either language. |
| Open Knowledge Pods from the Chat notice that identifies a Pod needing processing again. | [Light](chat-pod-refusal-light-en.png) · [Dark](chat-pod-refusal-dark-en.png) | [Dark](chat-pod-refusal-dark-de.png) |
| See what happened to a spoken question with 17 selected files, then remove a file to reach the limit of 16. | [Light](voice-attachments-light-en.png) | [Dark](voice-attachments-dark-de.png) |

[The Knowledge Pods journey](../../../../tests/e2e/local-knowledge-regression.spec.ts) changes
the interface language with the notice on screen. It also checks that a confirmed change exposes
the processing action in a hub that was already open. The administrator chooses which Pod to
process again. The test verifies the active model after processing.

[The Voice journey](../../../../tests/e2e/voice-dialogue.smoke.spec.ts) checks that the transcript
and answer each persist once, the request carries no attachments, and every file stays selected.
The last Remove action is reachable by scrolling the file list inside the Chat window.
