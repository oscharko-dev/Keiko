# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

## 1.9.1

### Improved

- An open window stays connected after a long break. A browser that is not connected gets a calm notice with the next step.
- Setting up a model gateway reports its findings in the open dialog, names an untrusted certificate and finds models at a bare Azure OpenAI address. A model nobody checked reads "tools not checked yet".
- App notices have their own row and no longer cover the workspace.
- A project's own subagents are kept as written, and a run says which ones it does not offer and why.

### Fixed

- Saved folder paths, file names and branches with long numbers are kept, so a Chat is found again after a restart.
- A Chat opened while the model list is still loading keeps its model.
- Several Workbenches with "New local worktree" on the same branch each get their own worktree, and Undo is refused where another window changed files.
- A failed check stays open until the same check passes.
- After closing or restarting the browser, a waiting Jira approval can be decided or stopped, and the Chat accepts messages again.
- A message refused right after a restart stays in the composer, and a stopped question does not come back after a reload.
- A question about a large Knowledge Pod is no longer answered twice.
- Models that refuse a temperature setting no longer fail citations, summaries, commit and Jira drafts.
- Keiko's own time limits and Stop are no longer shown as a failure of the model provider or MCP server.
- A change review nobody decided is reported as expired.
- Equal search hits in a connected folder keep the same order.
- Windows: Keiko stalls far less during questions and tool calls, because it no longer rechecks an unchanged settings file through PowerShell on every read.
- Typing quickly in the Editor and saving no longer loses or scrambles letters on a busy computer.
- Starting Keiko no longer counts as opening its start folder.
- A file left behind by an interrupted edit is removed at the next start.

## 1.9.0

### Before you update

- Copy your data folder before you update. The first start of this version upgrades the chat
  database, and Keiko 1.8.x cannot open it afterwards. To go back, restore the copy.

### Security

- Several security gaps of the earlier version are closed. Update.

### Fixed

- Spaces typed in the Editor are kept.

### Added

- Project checks for Python and Maven work behind a company package registry, and updates are more
  robust.

### Improved

- Chat and Coding Workbench have clearer views. The result of a run is stated once, in one card,
  and files and pictures are easier to work with.
- The Files and Git windows stay usable at small widths, and a read that failed can be retried.
- Knowledge Pods and Jira: an answer that was searched by keywords only says so, a sync survives
  single broken documents, and Jira reports and drafts are more reliable.

## 1.8.2

### Fixed

- Coding Workbench on macOS: after a coding run that can be undone, you can send the next message
  in the same window again, and the task opens again in another window. Before, "Start coding run"
  stayed greyed, or the task did not open, for up to 30 minutes. Sending the next message ends the
  offered Undo. #3904

## 1.8.1

### Fixed

- A verification with a skipped step is no longer reported as passed and does not prove a commit.
  Its report and `keiko verify` say "not fully checked"; the exit code of `keiko verify` is
  unchanged.
- Coding Workbench: a check that ran and failed is no longer replaced by a different check that
  passes afterwards on the same change. With Ask for approval and Supervised workspace the commit
  is then refused until the failed check passes, and the commit card names it. With Full access you
  can still commit, and the failure is recorded. The open checks are kept while Keiko runs; a
  restart forgets them.

## 1.8.0

### Before you update

- Stop Keiko and copy your data folder before you update. The first start of this version upgrades
  the database, and Keiko 1.7.2 or older cannot open it afterwards. The folder is called `.keiko`
  and is in the folder you start Keiko from or in your home folder; if you find both, copy both. If
  you set another data folder, copy that one. To go back, restore the copy and the keys that belong
  to it. #4931
- If you installed Keiko 1.7.1 or 1.7.2 globally with npm on Windows, update it by hand, because
  these versions cannot install a newer one from the app: stop Keiko, run
  `npm.cmd install --global --ignore-scripts @oscharko-dev/keiko@1.8.0` with the same Windows
  account, and check `keiko.cmd --version` before you start Keiko. If your organization manages the
  installation, ask your administrator. #4931

### New

- The Coding Workbench has a new frame: Changes, History and New task are in the header, the
  conversation gets most of the height, and questions, status and the input stay at the bottom.
  #4876 #4923
- When a Coding Workbench run has finished, a summary shows how the checks ended and how long it
  took. If files changed, you can review them or prepare a commit from there. On macOS the summary
  also shows how many files and lines changed. #4876 #4923
- You can search the loaded messages of a Coding Workbench conversation, see all keyboard shortcuts
  in one list, and stop a run with Escape; Keiko asks first when the run could be changing files.
  #4876 #4923
- While you review changes in the Coding Workbench, Keiko marks the files you have already opened,
  and you can collect several changed lines and add them to your message together. #4876 #4923
- On Windows, the Coding Workbench offers Plan, which reads the project and changes nothing. #4931
- On Windows, a Coding Workbench run can use the Knowledge Pods you select for it. #4931
- In Settings you choose the search model and the reranker for all Knowledge Pods. Before a new
  search model is used, Keiko shows how many pods and documents have to be processed again. #4928

### Improved

- When the Coding Workbench cannot change a file, it says why, whether the files were put back and
  what you can do. #4931
- A Coding Workbench run that has less protection than usual says so in a notice you can close.
  #4931 #4941
- When neither a container nor Keiko's own helper can run project checks on Windows, you can allow
  them on a copy of the project, with your account's file and network access. #4931
- Drafts, attachments and answers in the Coding Workbench stay with the task they belong to. #4923
- An approval in the Coding Workbench counts once and only while its request is open. #4931
- Keiko reads your npm settings the same way for updates, project checks and Coding Workbench runs,
  including global settings and redirected folders on Windows. #4931
- The connector menus in Chat and the Coding Workbench say whether a list is loading, could not be
  loaded or is empty, and Retry keeps your place. #4959
- When Git takes too long, the Git window, Files and the editor say so and offer Retry. #4952
- The Updates window reminds you of the backup before you install. #4931

### Fixed

- Coding Workbench: an ended run no longer blocks the next one, in any window, and nobody has to
  confirm it. A finished run keeps its result, also when another program still holds one of its files
  or Keiko cannot confirm that all its programs have ended. #4944
- Coding Workbench: a run that was cut off shows a note in its task until you close it. The note says
  what ended the run and which action was still open, and offers a problem report. Keiko never
  sends that action again by itself. #4944
- Coding Workbench: when a model calls a tool that does not exist or leaves out a required value,
  Keiko tells the model and the run goes on. #4944
- Coding Workbench: when a change to several files fails, Keiko takes it back more reliably. If it
  cannot put everything back, it says so and can show where a saved original is. #4931
- Coding Workbench: when the worktree of a task is gone, Keiko asks where to work next. It no
  longer moves on to your own folder by itself. It may also ask before it goes on with an old task
  from History. After the update, a window may ask once for each repository or folder. #4931
- Coding Workbench: when a build or another program creates files while Keiko reads, Keiko reads
  again and no longer takes the worktree for damaged. #4931
- Coding Workbench: it is ready again after a long pause or a slow model check, and says why when a
  run cannot start. #4630
- Coding Workbench: a run no longer waits for several gigabytes of free memory. It starts when
  about 1 GB is available, on macOS also whenever the system reports that memory is not short, and
  otherwise after one minute, unless macOS itself reports critically low memory. Runs started at the
  same moment may still follow each other.
  #4936 #4931
- Windows: runs and edits work on computers where application control blocks Keiko's own helper
  programs, and project checks can run after you allow them. #4931
- Coding Workbench: a single damaged answer from the model gateway no longer ends a coding run; Keiko
  asks again. #4931
- Coding Workbench on Windows: a run in Local can change files in your own folder; Keiko used to refuse
  such changes. #4964
- Windows: `keiko start` no longer gives up while Keiko is still starting on a busy computer. If it
  takes very long, Keiko goes on starting and the message says what to do. #4944
- Windows: `keiko stop` ends Keiko also when PowerShell is blocked or slow, and names what it could
  not end. #4944
- Windows: Keiko opens in the browser, recognizes that it already runs and keeps your models on
  computers that restrict PowerShell scripts, also when PowerShell answers late. #4794 #4959 #4923
- Redaction now also recognises fine-grained GitHub, npm and GitLab access tokens. #4931
- Windows: project checks with npm run on computers where Node.js was installed for all users.
  Windows used to refuse such a check before it started. #4931
- macOS: a Coding Workbench run starts also when Keiko's process supervisor is blocked; the macOS
  sandbox still applies. #4941
- macOS: project checks can read the project's Git index and work with an npm installed through
  Homebrew. #4931
- macOS: Keiko opens also in managed browsers that refuse local files. #4794 #4959
- Chat and Coding Workbench: a picture you attach shows its preview above the input. #4931
- Chat: queued messages keep their order when the computer's clock changes, and before you
  send a spoken question Keiko says when it would leave out attached files. #4928
- Chat: a Jira draft that could not be read can be loaded again. #4959
- Knowledge Pods: a PDF cited in an answer opens in Keiko instead of showing "Preview failed".
  #4905
- The German interface calls Coding History "Coding-Verlauf". #4905
- Knowledge Pods: Keiko also asks before it adds a redirected user folder or a mounted drive. #4952
- Files: all controls stay large enough to click when the workspace is scaled down. #4952
- Editor: choosing a line in the debugger's call stack moves the editor also when the file is
  already open. #4952
- You can save a problem report while Keiko's server is not reachable. #4959
- Model requests follow `NO_PROXY` also for IPv6 addresses and ranges. #4959
- Linux: stopping a run ends every program it started. #4923

### Known limits

- On a Windows computer where application control blocks Keiko's process supervisor, a Coding
  Workbench run works without the Windows sandbox: your account's file permissions and your network
  policy apply. Keiko still checks every tool request against the mode you chose. #4931
- On Windows, Keiko can stop responding while it prepares a very large project for a check: in our
  measurement about one minute with 50,000 files and more than three minutes with 200,000. #4931
- On Windows, a project check that needs Java or Maven can fail when their folder cannot be opened
  for the sandbox, for example because an administrator installed them in a protected place. #4931
- On Windows, where your organization does not let script files run, a project check that starts
  npm again or another tool of the project cannot run. Keiko then usually shows "Cannot run here";
  otherwise the check counts as failed. #4931
- On Windows and Linux, the Coding Workbench cannot undo a turn yet, and the summary after a run
  does not show how many files and lines changed. Changes lists the changed files. #4931
- Project checks exist for JavaScript and Maven projects. Keiko installs missing packages only with
  npm; Yarn, pnpm and Maven projects need theirs on the computer already. Python and Gradle projects
  have no check yet. #4931
- In a long Coding Workbench task, the search in a Knowledge Pod can close. Start a new task to use
  it again. #4931
- Keiko can fail to read a very large answer from Jira. Narrow the question, for example to one
  project. #4931
- A Jira report in Chat can end as incomplete, and name a missing permission, at the first issue
  whose type has no Story Points field, such as a bug. #4931
- When a great many Knowledge Pod chats are asked and deleted within a day, Keiko can refuse further
  ones. Restart Keiko to go on. #4931
- Keiko 1.7.2 or older cannot open the data of this version. It leaves the data untouched, but going
  back needs the copy you made before the update. #4931

## 1.7.2

### Fixed

- Chats with Knowledge Pods, Jira, GitHub or MCP sources keep answering however many questions you
  ask. Before, after about 64 questions since its start Keiko refused every further one with "Chat tool access
  is not authorized for this turn" for eight hours or until a restart; many Coding Workbench runs
  in one session could hit the same limit. #4931
- The Coding Workbench no longer stays blocked after an interrupted run: the model check runs again
  for new runs in every Workbench window. #4931
- On Windows computers whose IT blocks unknown programs (AppLocker, WDAC or similar), Coding
  Workbench runs start again. When Keiko's process supervisor cannot start, the run continues as a
  normal process without the operating system's isolation: Windows does not confine its network or
  files, and Keiko's own controls (the run's network settings, the workspace write guard, and the
  command approvals of the chosen mode) remain. At the end Keiko tries to stop the whole process
  tree with Windows' own tools and records whether it could confirm that every process it tracked
  has stopped. The run's evidence and the Activity Log record
  that the process guard was unavailable. #4931

## 1.7.1

### Fixed

- A Coding Workbench run no longer waits without end for free memory on a computer that has
  enough of it. Keiko asked for about 30 % of the computer's memory before every start, also
  the first; a run now needs at most about 3 GB free. On macOS, a run waits while the system reports memory
  pressure. The waiting notice says how much memory is needed and that you can close other apps or
  cancel. #4905
- Governed checks reach a package registry listed in `NO_PROXY` directly also when the entry is an
  IPv6 address or range, and a `host:port` entry applies only to that port. #4924 #4885

## 1.7.0

### Before you update

- The update changes how Keiko stores Knowledge Pods and Chat data, and Keiko 1.6.0 or older
  cannot open them afterwards. If you may want to go back, close Keiko and copy its data folder
  before you update. The folder is called `.keiko` and is in the folder you start Keiko from or in
  your home folder; if you find both, copy both. If you set another data folder, copy that one.
  #4899 #4885

### New

- The Knowledge Pods page has one list for documents, Jira, GitHub and collections. You create a
  pod with just a name, add documents to it, and processing starts by itself. Use in chat opens a
  new chat with the pod. #4899
- Before Keiko adds a whole top-level folder or a folder with more than 500 files to a pod, it asks
  once and shows the number of files. #4899
- In the Coding Workbench you can drag the divider between the changed files and the diff, with
  the mouse or the arrow keys. #4869

### Improved

- Keiko reads very large documents into Knowledge Pods reliably. A long healthy run is no longer
  stopped after 60 minutes, and a run interrupted by a restart or Pause continues from where it
  stopped. A failed update of a pod puts its previous content back. #4899
- Knowledge Pod answers to questions that combine several documents find the right passages more
  often, without losing exact identifiers. #4882
- Keiko indexes Knowledge Pods faster when the embedding model accepts several requests at once.
  #4780
- Keiko works behind an artifact gateway such as Nexus or Artifactory. The update check, the in-app
  update, the dependency install of governed checks and pip and uv in Coding runs read from the
  registry you configured instead of the public one. The in-app update no longer fails before npm
  starts. #4877 #4881

### Fixed

- On a Mac or Windows PC without Docker, the Coding Workbench runs its checks (type check, tests,
  lint, build) instead of skipping them. #4878
- Several Knowledge Pod chats at once on a slower model gateway no longer pause the model for 30
  seconds. #4925
- On macOS, the Files… dialog for adding documents accepts keyboard input and returns the files you
  picked. #4899
- Chat keeps unsent drafts, the last chosen model and older history across tabs, project switches
  and recovered replies. #4885
- Jira drafts created from Chat keep their epic links and parents and are not created twice after
  an interruption. #4885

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
