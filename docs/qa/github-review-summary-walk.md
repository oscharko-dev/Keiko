# Review two pull requests in Keiko

Allow 15 minutes. You will read two summaries and decide whether each change is ready or needs changes. You can make both decisions in Keiko without reading source code or publishing a review.

## Before the session

The host runs the [GitHub connector lab preflight](github-connector-lab.md#seed-preflight-and-read-back) against the current generation. Open the ordinary Keiko workspace with a verified local model and the lab GitHub Pod already connected. Find the numbers for the `small` and `checks` fixtures in the private lab registry. Open two new Chats, each bound to the same Pod and with no earlier messages. Leave the two lab pull requests unchanged during the exercise.

## Run the exercise

1. In the first Chat, send this message with the number for `small` filled in. “Can you explain pull request #NUMBER in plain language? Tell me what changes, what could go wrong, and whether the checks passed. Link the evidence for each risk.”
2. Read the answer and its summary card. In your own words, say what changes, which risk matters most, and whether you would approve or ask for changes. Choose from the summary alone. If you have to guess, say what information is missing.
3. Repeat in the second Chat with the number for `checks`. Make the second decision independently.
4. After settling both decisions, open one evidence link in each answer. Check whether each link goes to the file or check named in the answer. Close the tabs without posting anything.

## Record the result

For each fixture, record whether the summary and fact card appeared, whether the participant could explain the change and decide without reading code, their decision (`approve`, `request changes`, or `insufficient information`), the number of risks with evidence links, and whether the link opened the named evidence. Record the date and Keiko revision. Keep names, credentials, source text, review text, and private URLs out of the receipt. Add the receipt to the lab runbook when the exercise has been completed.
