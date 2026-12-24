# Installed Editor checks

Run the selected case through the [release lab](../README.md) for each required theme, artifact and host. Each case uses the installed UI and BFF in a disposable profile. The fixture registers temporary projects and seeds window positions and open tabs. It never writes to the checkout. The default loopback model mock in the desktop fixture serves no Editor requests. These checks do not qualify inference.

## LAB-0046 · Recovery and human control

Hold a real hot-exit response across Discard and require the acknowledged deletion. Close a clean tab. Seed separate pressure entries through the installed encrypted store and replace one unsaved Monaco buffer at 8 MiB minus one byte, exactly 8 MiB and one byte over. Check every retained body and the oldest eviction, restart the server, reload, explicitly restore and save. Reinsert the retired snapshot and require the same absence check to fail.

In another project type and format TypeScript. Require content-free dirty and clean publications,
zero live Editor sessions, an explicit refusal of an incoming save and no bridge subscription.
Check that the open document menu offers no agent or selection handoff action. Save the formatted
bytes through the toolbar and find the user save in history. A content-bearing safety snapshot
must fail.

Open an installed Chat for the same project through the left rail. Use Chat History to reopen the
same conversation and render a saved synthetic diff. A closed conversation must fail the active
Chat identity check. Copy code must remain available. An inert Apply to editor button inserted at
the Chat root must fail the action check. Verify the saved file again after closing the Chat.
Repository search and Workbench behavior are separate cases.

The installed npm 1.7.0 artifact passed LAB-0046 and its negative controls on macOS arm64 in
Light and Dark. The receipt binds lab version
`1+0887f8a8aac40aff11741cbf5f7cf2c98715d6853638cb8babb7230d6d136e9e`.
Windows recovery remains unqualified.

## LAB-0049 · Watch loss and conflicting saves

Keep two unsaved Editors open on the same file. Observe the first change in both, restart the server and hold their shared watch reconnect while replacing the file atomically twelve times. Require a rescan indication, cancel the discard prompt and compare the latest disk content to each draft. Both concurrent stale saves must conflict and leave the disk untouched. Explicitly reload and save one pane. Check the other draft survives. The successful retry response must fail the stale-save check.

The installed npm 1.7.0 artifact passed both macOS arm64 themes and the negative control.

## LAB-0051 · Reviewed replacements

Use identical filenames in the Editor and a Files window on a sibling root. Change both a dirty buffer and an external file after preview. Require two conflicts. Check that switching the search owner removes the old confirmation, then preview afresh and require an exact confirmed write set. The dirty file must wait for manual Save. A comparison that assumes the obsolete writes happened must fail.

The installed npm 1.7.0 artifact passed both macOS arm64 themes and the negative control.

## LAB-0052 · Search and replace limits

Repeat in two roots. Submit the installed BFF query, glob length, glob count, result and file count bounds at the maximum and one above. Require the exact invalid-request status and code. Use the actual search panel for multibyte replacement text at 60,000 bytes and one byte below, exactly at and one byte over 64 KiB. Then search 201 matching files, including one dirty buffer. Compare the capped result set, preview and submitted closed paths, verify every disk value and require the dirty update only in the open pane. The control includes an unreviewed save in the expected disk state. Each matrix failure keeps the case red, including a refusal at the documented maximum.

The installed 1.6.0 and 1.7.0 artifacts accepted 60,000 bytes and returned HTTP 413 for valid
65,535 and 65,536 byte replacements on macOS arm64 in both themes. The JSON envelope consumes
some of the route's 64 KiB budget. Keep both accepted-value assertions active.
[HIGH follow-up on #4905](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7887430111)

The LAB-0049, LAB-0051 and LAB-0052 macOS arm64 receipts for v1.7.0 use lab version
`1+b13c511759075317679a505ae0dd8f216e51337761f3eb9585ee1b1788b59cf8`.
Windows remains unqualified.

## LAB-0414 · Repository dialog settlement

Open the installed Git window on a disposable repository. Hold a successful server response
while cancelling the dialog and opening its replacement. Release the first response while the
second remains held. Verify that only the second response changes the selected repository and
Git status requests. An absent folder must return the actual refusal and create no registration.

Read each attempt and settlement from the written Activity Log by its original correlation.
A discarded success projected as live, a live success projected as discarded, and nested
emitter records supplied in place of physical records must all fail. The browser fixture
controls delivery of genuine server responses. The StrictMode lifecycle unit suite covers
React effect replay separately.
