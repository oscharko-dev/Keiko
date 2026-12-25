# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

## 1.9.1

### Security

- A security gap of the earlier version is closed. Update.

### Improved

- Coding Workbench: A project's own subagents are now offered even without a prompt of their own or with the mode "all". #4996
- Coding Workbench: A run names the project subagents it does not offer and why, except those the project switched off. #4996
- Settings and models: Model gateway setup keeps its dialog open until you have read its findings. #4996
- Settings and models: Model gateway setup names a certificate that is not trusted. #4996
- Settings and models: Model gateway setup looks for models at a bare Azure OpenAI address and asks for deployment names if none answers. #4996
- Settings and models: A model that nobody checked reads "tools not checked yet". #4996
- General: An open Keiko window now stays connected after a break of up to 12 hours, as long as Keiko keeps running. #4996
- General: Messages about a browser that is not connected now tell you to choose Connect browser. #4996
- General: App notices have their own row and no longer cover the workspace. #4996

### Fixed

- Chat: Saved folder paths, file names and branches with long numbers are kept, so a Chat is found again after a restart. #4996
- Chat: A Chat opened while the model list is still loading keeps its model. #4996
- Chat: A message refused right after a restart stays in the input field. #4996
- Chat: A question you stopped does not come back after a reload. #4996
- Coding Workbench: Several Workbenches with "New local worktree" on the same branch each get their own worktree. #4996
- Coding Workbench: Undo no longer takes back another Workbench's changes or your saves in Keiko; it is refused instead. #4996
- Coding Workbench: A failed check of a single file stays open until that same check passes; a passing run of the whole test suite no longer clears it. #4996
- Coding Workbench: A run that is waiting for you to trust the repository's build files shows the button again after you reopen its window. #4996
- Coding Workbench: A model whose tool check never finished now offers the button to check it, instead of saying that it cannot use tools. #4996
- Coding Workbench: A change review that nobody decided is reported as expired. #4996
- Editor: Typing quickly and saving no longer loses or scrambles letters on a busy computer. #4996
- Files: Equal search hits in a connected folder keep the same order. #4996
- Files: On Windows, if Keiko is stopped just after replacing a single file, the leftover copy of the old file is now removed at the next start. #4996
- Jira: After closing or restarting the browser, a waiting approval can be decided or stopped, and the Chat accepts messages again. #4996
- Knowledge Pods: A question about a large Knowledge Pod is no longer answered again just because Keiko's own list of its documents had more pages. #4996
- Settings and models: Models that refuse a temperature setting no longer fail citations, summaries, commit drafts and Jira drafts. #4996
- Settings and models: Keiko's own time limits and Stop are no longer shown as a failure of the model provider or MCP server. #4996
- Start and stop: Starting Keiko from a folder it already knows no longer switches new chats to that folder. #4996
- General: On Windows, Keiko stalls far less during questions and tool calls, because it no longer rechecks an unchanged settings file through PowerShell on every read. #4996

## 1.9.0

### Before you update

- Stop Keiko and copy your data folder before you update. The first start of this version upgrades the chat database, and Keiko 1.8.x cannot open it afterwards. To go back, restore the copy. #4967
- If you installed Keiko globally with npm, update to this version by hand: stop Keiko and run `npm install --global --ignore-scripts @oscharko-dev/keiko@1.9.0` (on Windows `npm.cmd`), because an npm installation of 1.8.x cannot update itself from the app. #4967

### Security

- Several security gaps of the earlier version are closed. Update.

### New

- Chat: Files and pictures you send now appear as cards with their message in Chat and Coding Workbench; Chat keeps a picture's preview only for about 30 minutes. #4967
- Chat: A sent picture opens large: page through the pictures, download one, and switch between window size and original size. #4967
- Coding Workbench: On Windows without a container runtime, the Coding Workbench can now check a Python project: it loads the packages listed in its requirements files from your package source and runs the tests with pytest. #4967
- Jira: Jira reports now also give time estimates in person days, based on the working hours set in your Jira, together with remaining and logged time and the open work per person. #4967
- Jira: Jira reports can show a board's sprints: which tickets were there at the start, which were added and which were done, plus the average completed estimate of the closed sprints. #4967
- General: There are new copy buttons for tables and error messages, and for tool input and output in the Coding Workbench. #4967

### Improved

- Chat: Five Chats answering at once no longer make the rest of the page wait. #4905
- Coding Workbench: The result of a run is now stated once, in one card. #4967
- Coding Workbench: The result card of a Coding Workbench run now also says when a commit, push or pull request the run tried did not happen or was not confirmed, why, and offers to try again or to open Git. #4967
- Git: In a narrow window, the list of files and the differences now stand one above the other. #4967
- Jira: Jira warns before it sends a change again that Jira did not confirm the first time. #4967
- Jira: Jira says when only part of the issues was created. #4967
- Jira: Jira offers to renew access when the token no longer works. #4967
- Knowledge Pods: Knowledge Pods say in your language why processing failed and what to do. #4838 #4963
- Knowledge Pods: An answer from a Knowledge Pod that was searched by keywords only says so. #4838 #4963
- Knowledge Pods: A follow-up search in a Knowledge Pod returns more passages when the model has room for them, and a repeated search brings the next best ones. #4842
- Updates and installation: When your package source refuses the update check, the Updates window now says whether a sign-in is missing, or is expired or wrong. #4963
- Updates and installation: From this version on, an npm installation can update itself from the app: Keiko installs the new version beside the running one and, if the new one does not start, goes back to the old one as long as your data was not converted yet. #4967
- Project checks: On Windows, a Maven project check now fetches the packages it needs with your own Maven settings, so it also works behind a company package registry. #4967

### Fixed

- Chat: Regenerating an answer now sends your question's documents and picture again instead of silently dropping them, and says so if the picture is no longer available. #4885
- Chat: Keiko no longer says a document was included when the model received none of it. #4885
- Chat: Long Chats can be read back to their first message; before, only the last 200 messages could be reached. #4885
- Chat: A voice change made while the list of voices was loading is no longer lost. #4885
- Chat: A spoken message waiting to be sent is no longer given up when its model is switched off, so you can activate the model and retry. #4905
- Chat: In narrow windows, the model button's tooltip and screen-reader name now say which model is selected. #4883
- Chat: After a restart, a calm "connect the browser" notice appears instead of a red technical error. #4947
- Chat: A Chat opened with "Use in chat" no longer shows a finished pod as still processing, and the click is no longer lost while Keiko is still loading. #4885 #4905
- Coding Workbench: A long run is no longer ended when it asks for its 65th approval within an hour. #4967
- Coding Workbench: A file detail that could not be read says so and can be retried. #4884
- Coding Workbench: The model notice no longer names another model for a moment before your saved choice is loaded, and two browser tabs see each other's choice. #4887
- Coding Workbench: Picking an already activated model no longer sends an extra test request first. #4931
- Coding Workbench: A read of changes that ran out of time is explained and can be retried. #4931
- Coding Workbench: Text you type while your workspace is still being read is no longer erased when that read then closes the restored task. #4967
- Editor: Spaces typed in the Editor are kept. #4967
- Files: Files no longer shows removed entries after you return to the project folder. #4905
- Files: "Remove connection only; keep chat sources" is no longer blocked by another folder that is still updating. #4905
- Files: Buttons stay large enough to hit when the workspace is zoomed out. #4947
- Git: The Git window keeps its Commit button and the buttons below usable at small heights. #4905 #4947 #4963
- Git: The list of changed files stays visible during a merge conflict. #4905 #4947 #4963
- Git: A history or diff that fails to load for any reason, not only a timeout, now offers Retry. #4947
- Jira: Large answers no longer fail as malformed, for example long project lists or big searches. #4967
- Jira: When a sign-in proxy answers a connection check instead of Jira, the Pod now says so and is no longer shown as ready from an earlier check. #4905
- Jira: A Coding Workbench run now goes on when Jira itself rejects a change, for example for invalid values or missing permission. #4967
- Jira: The list of components now loads. #4967
- Jira: Changing application roles works. #4967
- Jira: Deleting, archiving or restoring a project is no longer refused just because the project type was left out. #4967
- Jira: A reviewed draft is no longer refused after you renew the token. #4885
- Jira: Drafting again after a requirement got a new revision finds the issues already created instead of creating them twice. #4885
- Knowledge Pods: An unexpected error in one document no longer stops the processing of the other documents. #4838
- Knowledge Pods: Adding files to a pod that uses an older search model now moves it to the current one. #4838
- Knowledge Pods: When very many passages contain a name or number you search for, the ones that fit your question best are picked instead of an arbitrary set. #4838 #4842 #4885
- Knowledge Pods: While the search model for all pods is being changed, the screen names the model that the running change uses. #4885 #4887
- Knowledge Pods: Stop can no longer end a newer change from an outdated window. #4885 #4887
- Knowledge Pods: The keyboard focus is no longer lost after you confirm or cancel adding a large folder. #4885
- Settings and models: A failed "Deactivate" no longer shows as a failed model check. #4842
- Settings and models: A failed reload of the models no longer keeps showing the old search model. #4842
- Project checks: A stopped Podman machine is no longer chosen. #4885
- Project checks: They now work with a company proxy that has an https address. #4885 #4905
- Project checks: They say when the company proxy does not answer. #4885 #4905
- Project checks: npm installs from your own scoped registry are no longer refused. #4885 #4905

## 1.8.2

### Fixed

- Coding Workbench: On macOS, after a coding run that can be undone, you can send the next message in the same window again, and the task opens again in another window. Before, "Start coding run" stayed greyed, or the task did not open, for up to 30 minutes. Sending the next message ends the offered Undo. #3904

## 1.8.1

### Fixed

- A verification with a skipped step is no longer reported as passed and does not prove a commit. Its report and `keiko verify` say "not fully checked"; the exit code of `keiko verify` is unchanged. #4931
- Coding Workbench: A check that ran and failed is no longer replaced by a different check that passes afterwards on the same change. With Ask for approval and Supervised workspace the commit is then refused until the failed check passes, and the commit card names it. With Full access you can still commit, and the failure is recorded. The open checks are kept while Keiko runs; a restart forgets them. #4931

## 1.8.0

### Before you update

- Stop Keiko and copy your data folder before you update. The first start of this version upgrades the database, and Keiko 1.7.2 or older cannot open it afterwards. The folder is called `.keiko` and is in the folder you start Keiko from or in your home folder; if you find both, copy both. If you set another data folder, copy that one. To go back, restore the copy and the keys that belong to it. #4931
- If you installed Keiko 1.7.1 or 1.7.2 globally with npm on Windows, update it by hand, because these versions cannot install a newer one from the app: stop Keiko, run `npm.cmd install --global --ignore-scripts @oscharko-dev/keiko@1.8.0` with the same Windows account, and check `keiko.cmd --version` before you start Keiko. If your organization manages the installation, ask your administrator. #4931

### New

- Coding Workbench: The Coding Workbench has a new frame: Changes, History and New task are in the header, the conversation gets most of the height, and questions, status and the input stay at the bottom. #4876 #4923
- Coding Workbench: When a Coding Workbench run has finished, a summary shows how the checks ended and how long it took. If files changed, you can review them or prepare a commit from there. On macOS the summary also shows how many files and lines changed. #4876 #4923
- Coding Workbench: You can search the loaded messages of a Coding Workbench conversation, see all keyboard shortcuts in one list, and stop a run with Escape; Keiko asks first when the run could be changing files. #4876 #4923
- Coding Workbench: While you review changes in the Coding Workbench, Keiko marks the files you have already opened, and you can collect several changed lines and add them to your message together. #4876 #4923
- Coding Workbench: On Windows, the Coding Workbench offers Plan, which reads the project and changes nothing. #4931
- Coding Workbench: On Windows, a Coding Workbench run can use the Knowledge Pods you select for it. #4931
- Knowledge Pods: In Settings you choose the search model and the reranker for all Knowledge Pods. Before a new search model is used, Keiko shows how many pods and documents have to be processed again. #4928

### Improved

- Coding Workbench: When the Coding Workbench cannot change a file, it says why, whether the files were put back and what you can do. #4931
- Coding Workbench: A Coding Workbench run that has less protection than usual says so in a notice you can close. #4931 #4941
- Coding Workbench: Drafts, attachments and answers in the Coding Workbench stay with the task they belong to. #4923
- Coding Workbench: An approval in the Coding Workbench counts once and only while its request is open. #4931
- Git: When Git takes too long, the Git window, Files and the editor say so and offer Retry. #4952
- Updates and installation: The Updates window reminds you of the backup before you install. #4931
- Project checks: When neither a container nor Keiko's own helper can run project checks on Windows, you can allow them on a copy of the project, with your account's file and network access. #4931
- General: Keiko reads your npm settings the same way for updates, project checks and Coding Workbench runs, including global settings and redirected folders on Windows. #4931
- General: The connector menus in Chat and the Coding Workbench say whether a list is loading, could not be loaded or is empty, and Retry keeps your place. #4959

### Fixed

- Chat: In Chat and Coding Workbench, a picture you attach shows its preview above the input. #4931
- Chat: Queued messages keep their order when the computer's clock changes, and before you send a spoken question Keiko says when it would leave out attached files. #4928
- Chat: A Jira draft that could not be read can be loaded again. #4959
- Coding Workbench: An ended run no longer blocks the next one, in any window, and nobody has to confirm it. A finished run keeps its result, also when another program still holds one of its files or Keiko cannot confirm that all its programs have ended. #4944
- Coding Workbench: A run that was cut off shows a note in its task until you close it. The note says what ended the run and which action was still open, and offers a problem report. Keiko never sends that action again by itself. #4944
- Coding Workbench: When a model calls a tool that does not exist or leaves out a required value, Keiko tells the model and the run goes on. #4944
- Coding Workbench: When a change to several files fails, Keiko takes it back more reliably. If it cannot put everything back, it says so and can show where a saved original is. #4931
- Coding Workbench: When the worktree of a task is gone, Keiko asks where to work next. It no longer moves on to your own folder by itself. It may also ask before it goes on with an old task from History. After the update, a window may ask once for each repository or folder. #4931
- Coding Workbench: When a build or another program creates files while Keiko reads, Keiko reads again and no longer takes the worktree for damaged. #4931
- Coding Workbench: It is ready again after a long pause or a slow model check, and says why when a run cannot start. #4630
- Coding Workbench: A run no longer waits for several gigabytes of free memory. It starts when about 1 GB is available, on macOS also whenever the system reports that memory is not short, and otherwise after one minute, unless macOS itself reports critically low memory. Runs started at the same moment may still follow each other. #4936 #4931
- Coding Workbench: On Windows, runs and edits work on computers where application control blocks Keiko's own helper programs, and project checks can run after you allow them. #4931
- Coding Workbench: A single damaged answer from the model gateway no longer ends a coding run; Keiko asks again. #4931
- Coding Workbench: On Windows, a run in Local can change files in your own folder; Keiko used to refuse such changes. #4964
- Coding Workbench: On macOS, a Coding Workbench run starts also when Keiko's process supervisor is blocked; the macOS sandbox still applies. #4941
- Coding Workbench: On Linux, stopping a run ends every program it started. #4923
- Editor: Choosing a line in the debugger's call stack moves the editor also when the file is already open. #4952
- Files: All controls stay large enough to click when the workspace is scaled down. #4952
- Knowledge Pods: A PDF cited in an answer opens in Keiko instead of showing "Preview failed". #4905
- Knowledge Pods: Keiko also asks before it adds a redirected user folder or a mounted drive. #4952
- Project checks: On Windows, project checks with npm run on computers where Node.js was installed for all users. Windows used to refuse such a check before it started. #4931
- Project checks: On macOS, project checks can read the project's Git index and work with an npm installed through Homebrew. #4931
- Start and stop: On Windows, `keiko start` no longer gives up while Keiko is still starting on a busy computer. If it takes very long, Keiko goes on starting and the message says what to do. #4944
- Start and stop: On Windows, `keiko stop` ends Keiko also when PowerShell is blocked or slow, and names what it could not end. #4944
- Start and stop: On Windows, Keiko opens in the browser, recognizes that it already runs and keeps your models on computers that restrict PowerShell scripts, also when PowerShell answers late. #4794 #4959 #4923
- Start and stop: On macOS, Keiko opens also in managed browsers that refuse local files. #4794 #4959
- General: Redaction now also recognises fine-grained GitHub, npm and GitLab access tokens. #4931
- General: The German interface calls Coding History "Coding-Verlauf". #4905
- General: You can save a problem report while Keiko's server is not reachable. #4959
- General: Model requests follow `NO_PROXY` also for IPv6 addresses and ranges. #4959

### Known limits

- Coding Workbench: On a Windows computer where application control blocks Keiko's process supervisor, a Coding Workbench run works without the Windows sandbox: your account's file permissions and your network policy apply. Keiko still checks every tool request against the mode you chose. #4931
- Coding Workbench: On Windows and Linux, the Coding Workbench cannot undo a turn yet, and the summary after a run does not show how many files and lines changed. Changes lists the changed files. #4931
- Jira: Keiko can fail to read a very large answer from Jira. Narrow the question, for example to one project. #4931
- Jira: A Jira report in Chat can end as incomplete, and name a missing permission, at the first issue whose type has no Story Points field, such as a bug. #4931
- Knowledge Pods: In a long Coding Workbench task, the search in a Knowledge Pod can close. Start a new task to use it again. #4931
- Knowledge Pods: When a great many Knowledge Pod chats are asked and deleted within a day, Keiko can refuse further ones. Restart Keiko to go on. #4931
- Updates and installation: Keiko 1.7.2 or older cannot open the data of this version. It leaves the data untouched, but going back needs the copy you made before the update. #4931
- Project checks: On Windows, Keiko can stop responding while it prepares a very large project for a check: in our measurement about one minute with 50,000 files and more than three minutes with 200,000. #4931
- Project checks: On Windows, a project check that needs Java or Maven can fail when their folder cannot be opened for the sandbox, for example because an administrator installed them in a protected place. #4931
- Project checks: On Windows, where your organization does not let script files run, a project check that starts npm again or another tool of the project cannot run. Keiko then usually shows "Cannot run here"; otherwise the check counts as failed. #4931
- Project checks: Project checks exist for JavaScript and Maven projects. Keiko installs missing packages only with npm; Yarn, pnpm and Maven projects need theirs on the computer already. Python and Gradle projects have no check yet. #4931

## 1.7.2

### Fixed

- Chats with Knowledge Pods, Jira, GitHub or MCP sources keep answering however many questions you ask. Before, after about 64 questions since its start Keiko refused every further one with "Chat tool access is not authorized for this turn" for eight hours or until a restart; many Coding Workbench runs in one session could hit the same limit. #4931
- The Coding Workbench no longer stays blocked after an interrupted run: the model check runs again for new runs in every Workbench window. #4931
- On Windows computers whose IT blocks unknown programs (AppLocker, WDAC or similar), Coding Workbench runs start again. When Keiko's process supervisor cannot start, the run continues as a normal process without the operating system's isolation: Windows does not confine its network or files, and Keiko's own controls (the run's network settings, the workspace write guard, and the command approvals of the chosen mode) remain. At the end Keiko tries to stop the whole process tree with Windows' own tools and records whether it could confirm that every process it tracked has stopped. The run's evidence and the Activity Log record that the process guard was unavailable. #4931

## 1.7.1

### Fixed

- A Coding Workbench run no longer waits without end for free memory on a computer that has enough of it. Keiko asked for about 30 % of the computer's memory before every start, also the first; a run now needs at most about 3 GB free. On macOS, a run waits while the system reports memory pressure. The waiting notice says how much memory is needed and that you can close other apps or cancel. #4905
- Governed checks reach a package registry listed in `NO_PROXY` directly also when the entry is an IPv6 address or range, and a `host:port` entry applies only to that port. #4924 #4885

## 1.7.0

### Before you update

- The update changes how Keiko stores Knowledge Pods and Chat data, and Keiko 1.6.0 or older cannot open them afterwards. If you may want to go back, close Keiko and copy its data folder before you update. The folder is called `.keiko` and is in the folder you start Keiko from or in your home folder; if you find both, copy both. If you set another data folder, copy that one. #4899 #4885

### New

- The Knowledge Pods page has one list for documents, Jira, GitHub and collections. You create a pod with just a name, add documents to it, and processing starts by itself. Use in chat opens a new chat with the pod. #4899
- Before Keiko adds a whole top-level folder or a folder with more than 500 files to a pod, it asks once and shows the number of files. #4899
- In the Coding Workbench you can drag the divider between the changed files and the diff, with the mouse or the arrow keys. #4869

### Improved

- Keiko reads very large documents into Knowledge Pods reliably. A long healthy run is no longer stopped after 60 minutes, and a run interrupted by a restart or Pause continues from where it stopped. A failed update of a pod puts its previous content back. #4899
- Knowledge Pod answers to questions that combine several documents find the right passages more often, without losing exact identifiers. #4882
- Keiko indexes Knowledge Pods faster when the embedding model accepts several requests at once. #4780
- Keiko works behind an artifact gateway such as Nexus or Artifactory. The update check, the in-app update, the dependency install of governed checks and pip and uv in Coding runs read from the registry you configured instead of the public one. The in-app update no longer fails before npm starts. #4877 #4881

### Fixed

- On a Mac or Windows PC without Docker, the Coding Workbench runs its checks (type check, tests, lint, build) instead of skipping them. #4878
- Several Knowledge Pod chats at once on a slower model gateway no longer pause the model for 30 seconds. #4925
- On macOS, the Files… dialog for adding documents accepts keyboard input and returns the files you picked. #4899
- Chat keeps unsent drafts, the last chosen model and older history across tabs, project switches and recovered replies. #4885
- Jira drafts created from Chat keep their epic links and parents and are not created twice after an interruption. #4885

## 1.6.0

### Before you update

- Keiko no longer publishes a Linux download. On Linux, install Keiko from the npm package. An
  installed Linux archive from an earlier release keeps working, but it no longer updates itself and
  tells you to install the npm package with `npm install -g @oscharko-dev/keiko`. macOS and Windows
  downloads are unchanged. #4851
- If you use more than one embedding model, some Knowledge Pods may need a re-index after the
  update. Keiko now answers every Knowledge Pod question with one central embedding model, so
  answers never mix two embedding spaces. After the update, Keiko keeps the model most of your pods
  already use. Pods indexed with another model do not answer until they are re-indexed. The
  Knowledge Pods page names them; choose "Re-index these pods" and then "Start re-indexing". Until
  then, a question to such a pod says that it needs a re-index. If you replaced the embedding model
  your pods were indexed with before the update, all of them need a re-index, and the page asks what
  should happen to each pod. #4821
- The update changes how Keiko stores Knowledge Pods, and there is no way back with the same data. An
  older Keiko, such as 1.5.19, cannot open them afterwards. If you may want to go back, close Keiko
  and copy its data folder before you update. The folder is called `.keiko` and is in the folder you
  start Keiko from or in your home folder; if you find both, copy both. If you set another data
  folder, copy that one. #4821

### New

- Speed gauge: Chat and the Coding Workbench show the speed of the model in a small gauge next to
  the model name. It is coloured while the model answers and grey afterwards with the last measured
  speed. Hover over it, focus it or tap it to see the details. The value is measured exactly in
  tokens per second. #4868
- Keiko can search your Knowledge Pods again while it answers. When the first passages are not
  enough, the model searches with other words before it answers or says that the documents do not
  cover the question. #4831
- Changing the embedding model is safe. When the configured embedding model changes, the Knowledge
  Pods page asks before anything happens, and for each pod you choose to re-index it, delete it or
  leave it. Re-indexed pods keep answering with the old model until all of them are ready, then
  switch together. #4821

### Improved

- Knowledge Pod answers find the right passage more reliably. Keiko ranks a passage by how much of
  your question it covers, so a single shared word counts for little. If you use a reranker, it now
  judges more passages before Keiko picks the best ones. #4831
- Keiko indexes Knowledge Pods with many short documents in fewer model requests when the embedding
  model accepts several texts at once. #4831
- Settings > Models is easier to read. It shows the gateway connection, the model roles and the
  models grouped by kind. Each model has one status word, and every row uses the same buttons and
  menu. You activate models one at a time, from their own row. #4821
- Messages are calmer. Red appears only for a real error, a risk of data loss or a security risk.
  Setup steps and things that still need doing appear as hints with a next step. #4821
- Keiko remembers your models. An activated model stays activated after an update. Keiko forgets it
  when you install Keiko anew, change the connection or its credentials, deactivate it, or a check
  proves that it fails. #4849
- The Coding Workbench remembers the model you chose, also in another browser, on another port and
  after an update. A new Chat starts with the chat model you used last. #4849

### Fixed

- A model check that did not finish no longer shows the whole gateway as failed. #4821
