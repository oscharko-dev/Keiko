# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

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
- On a Windows computer where application control blocks Keiko's process supervisor, a Coding
  Workbench run works without the Windows sandbox: your account's file permissions and your network
  policy apply. The Workbench now says so in a notice you can close. Keiko still checks every tool
  request against the mode you chose. #4931

### New

- The Coding Workbench has a new frame. Changes, History and New task are in the header, the
  conversation gets most of the height, and the open question, one status line and the same input
  as in Chat stay at the bottom. #4876 #4923
- Every finished turn ends with one summary: the changed files, the checks and their result, the
  duration, and undo. #4876 #4923
- You can search the text of a Coding Workbench conversation, and stop a run with Escape. Keiko asks
  first when the run could be writing. #4876 #4923
- On Windows, the Coding Workbench offers Plan, which reads the project and changes nothing, and
  answers from the Knowledge Pods you select for a run. #4931

### Improved

- On Windows, a change to several files is written completely or taken back, and an interrupted
  change is cleaned up after the next start. When something cannot be put back, the Workbench names
  it instead of calling the run done. #4931
- When neither a container nor Keiko's step supervisor can run on Windows, the project's checks can
  run on a private copy of the project after you allowed it. #4931
- Files keeps every control large enough to click in small windows, and when Git takes too long the
  Git window, Files and the editor say so and offer Retry. #4952
- The connector menus in Chat and the Coding Workbench say whether a list is loading, could not be
  loaded or is empty, and Retry keeps your place. #4931 #4959

### Fixed

- Coding tasks from History open again after a recovered run, and a finished recovery no longer
  blocks new messages. #4944
- Keiko opens in the browser on managed computers: on a Mac also when the browser refuses local
  files, on Windows also when PowerShell scripts are restricted. #4794 #4959
- On Windows computers that restrict PowerShell scripts, Keiko recognizes an instance that already
  runs, stops it, and keeps its remembered models. #4794 #4923
- On a Mac, a Coding Workbench run starts also when Keiko's own process supervisor cannot run. The
  macOS sandbox still applies, and a notice says what Keiko cannot confirm. #4941
- Drafts, attachments and answers in the Coding Workbench stay with the task they belong to. #4923
- Before Keiko replaces the search model of your Knowledge Pods, it asks and shows which pods have
  to be processed again. #4928
- Chat keeps queued messages and their order when the computer's clock changes, and warns before it
  leaves out a file. #4928
- You can save a problem report while Keiko's server is not reachable. #4959
- Model requests follow `NO_PROXY` also for IPv6 addresses and ranges. #4959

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
