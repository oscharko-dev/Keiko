# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

## 1.6.0

### Before you update

- Keiko no longer publishes a Linux download. On Linux, install Keiko from the npm package. An
  installed Linux archive from an earlier release keeps working, but it no longer updates itself
  and tells you to install the npm package with `npm install -g @oscharko-dev/keiko`. macOS and
  Windows downloads are unchanged. #4851
- Keiko now answers every Knowledge Pod question with one embedding model, the one marked “In use”
  in Settings > Models. A Knowledge Pod that was indexed with another embedding model no longer
  contributes to answers until you open it and choose “Full re-embed current model”. If you only
  use one embedding model, there is nothing to do. #4831

### New

- Speed gauge: Chat and the Coding Workbench show the speed of the model in a small gauge next to
  the model name. It is coloured while the model answers and grey afterwards with the last measured
  speed. Hover over it, focus it or tap it to see the details. The value is measured exactly in
  tokens per second. #4868
- Keiko can search your Knowledge Pods again while it answers. When the first passages are not
  enough, the model searches with other words before it answers or says that the documents do not
  cover the question. #4831

### Improved

- Knowledge Pod answers find the right passage more reliably. A passage that only shares a single
  word with your question no longer outranks one that answers it. If you use a reranker, it now
  judges more passages before Keiko picks the best ones. #4831
- Keiko indexes Knowledge Pods with many short documents in fewer model requests. #4831
- Settings > Models is easier to read. It shows the gateway connection, the model roles and the
  models grouped by kind. Each model has one status word, and every row uses the same buttons and
  menu. You activate models one at a time, from their own row. #4821
- Messages are calmer. Red appears only for a real error, a risk of data loss or a security risk.
  Setup steps and things that still need doing appear as hints with a next step. #4821
- Keiko remembers your models. An activated model stays activated after an update. Keiko forgets it
  when you install Keiko anew, change the connection or its credentials, deactivate it, or a
  check proves that it fails. #4849
- The Coding Workbench remembers the model you chose, also in another browser, on another port and
  after an update. A new Chat starts with the chat model you used last. #4849

### Fixed

- A model check that did not finish no longer shows the whole gateway as failed. #4821
