# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

## 1.7.3

### Fixed

- On Windows computers whose IT blocks unknown programs (AppLocker, WDAC or similar), Coding
  Workbench runs start again. 1.7.2 was meant to start them without Keiko's process supervisor,
  but the refusal was not recognised and every run ended seconds after its start. #4936
- The model speed gauge of the Coding Workbench shows the model's speed while it answers. Before,
  it often said that no answer had been measured yet, because the Workbench shows the model's text
  in slices and the gauge read each slice as a pause. #4936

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
