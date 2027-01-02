# Changelog

From 1.6.0 on, this file holds one entry per Keiko release, written for the people who use Keiko.
The GitHub Release of each version carries the same text. Earlier releases keep their notes in
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). How versions are numbered is
described in the [release policy](docs/release/release-policy.md).

## 1.18.0

### Before you update

- Keiko 1.16.0 and 1.17.0 were not published. These notes cover everything since 1.15.0. #5012
- Stop Keiko and copy your data folder before updating: the first start upgrades the database, which Keiko 1.14.x and 1.15.x cannot open afterwards, so restore your copy to go back. It also refreshes the saved conversation summaries of chats that used tools. #5058 #5071
- Git: Without a GitHub connection, a repository’s own Git configuration no longer sets connection settings such as certificates, a proxy or extra headers. Where it holds one, fetch, pull and push stop before contacting the server. Move the setting to your user Git settings and remove it from the repository; transfer tuning such as `http.postBuffer` can stay. #5062

### New

- Updates and installation: Administrators can now point update checks and downloads to an HTTPS release mirror. #4880
- Editor: You can stage a single saved change from the gutter and leave other changes for later. #5067
- Chat: Open Word and Excel citations from a Knowledge Pod to read the cited passage and its recorded location, and download originals up to 16 MB. #5067

### Improved

- Knowledge Pods: while small files are processed, the pod page names the file in progress beside its place in the run. #4904
- Packages: Keiko now refuses a package registry sign-in over plain HTTP outside your internal network and tells you to switch the registry URL to HTTPS. Inside the network it says so once. #4924

- Coding Workbench: The commit result names the checks that passed on what was committed, with their package folders. #4931
- Coding Workbench: A line under the input says that your unsent task text is kept as a draft, and lets you clear it and undo that. #5012
- Coding Workbench: The controls under the input now stay in one line, also in a narrow window and while a task runs. What finds no room there moves behind the plus, which marks and names what is switched on. #5012
- Coding Workbench: One button now says what Keiko does and what it may do, for example “Plan · Full access”, and opens both choices in one list. In a narrow window the two stand one above the other. #5012
- Coding Workbench: Project, location and branch stand in one line above the input of a new task and make room once the task has begun; the plus brings them back. #5012
- Coding Workbench: The thinking effort of a model is now chosen in the model list. #5012
- Coding Workbench: While no task runs, the line saying that no run is active is no longer shown above the input. Screen readers still announce it. #5012
- Coding Workbench: Permission notes and instructions now call Keiko by its name instead of “the agent”, in English and German. #5012
- Coding Workbench: The dependency message now explains that on macOS, outside Docker or Podman, existing dependencies are kept and some projects are skipped. #4885
- Coding Workbench: When an approval card is longer than the window, "Read on" leads you through it, and "Allow once" or "Apply change" is offered once you have seen its end. #5071
- Coding Workbench: A very large change, shown in parts, says beside the answers which part is on screen and how many files are affected, and leads to the other parts. #5071
- Coding Workbench: Confirmation questions that need scrolling in a low window open at their title. #5071
- Coding Workbench: The pull request description is shown above the buttons that approve and apply it. #5071
- Chat and Coding Workbench: Jira approvals use the selected names from the current write check. When a name is missing or ambiguous, the card says that the name is unavailable and keeps the requested ID visible. #5067
- Coding Workbench on Windows: When Windows reports low virtual memory, Keiko briefly queues new starts while you can still stop a waiting task. #4929
- Chat: The controls under the input now stay in one line at every window width, with attaching, skills and connectors behind the plus. Dictation, reading answers aloud and the speed and context readings also move there when room is short. #5012
- Chat: A selected skill uses the free space under the input for its name and shows the full name when you point at it. #5012
- Chat: The Skills window offers one New skill action, with drafting beside it. #5012
- Chat: A question you stopped can be put back into the empty input with Retry in composer, so you can review it before sending. #5012
- Chat: Before you regenerate an answer to a question with images, Keiko says that it needs the original images. #5012
- Chat: While a message still waits for a connection to Keiko, a short notice says so. #5012
- Chat: The notice that asks you to activate a model is shorter. #5012
- Chat: See in one line how many sources are connected and how many are not ready. Open the list to inspect or remove individual sources. #5067
- Chat and Coding Workbench: The hint for setting up a model is shorter and no longer repeats what its button does. #5012
- Chat and Coding Workbench: The arrow keys go from entry to entry in the plus menu. #5012
- Chat and Coding Workbench: The speed dial moves when the first timed output arrives and shows its wait time while Keiko measures the speed. #4842
- Chat and Coding Workbench: Instructions for retrying a message, choosing a model or enabling the microphone use larger text. #4883
- Editor: The status bar, the outline and the notices of the editor now appear in German when you use Keiko in German. #4963
- Editor: The status bar counts errors and warnings in words. #4867
- Settings: The open tab is marked once, by its underline, without a second filled background. #5012
- Settings: The editor settings are fully translated into German and explain each option in plain words. #4963
- Settings: Keiko explains why an AI function of the editor is off and who can change it, instead of showing an internal code. #4867
- Settings: Model check details and role selectors have clearer edges against the surrounding rows. #4842
- Settings: Embedding and other model rows open Details in the actions column. Voice setup stays available where needed. #4873
- Settings: Open Details on a chat model to compare its cost and speed classes before checking it. #4873
- Desktop: In German, Keiko now says “du” everywhere, in every window, message and command, instead of switching between “du” and “Sie”. #4867
- Desktop: Symbols in icon-only buttons, such as the X that removes a selected skill, are now centred. #5012
- Desktop: Large dialogs keep a wider margin to the edges of the screen. #5012
- Desktop: The connector menu follows your text size setting. #5012
- Jira: The dialog that connects Jira now has a button named Connect. #5012
- Knowledge Pods: With a model that takes little text at once, more of your documents fit into a question again. #4931
- Knowledge Pods: The dialog for a new Pod has a shorter title, field label and button. #5012
- Knowledge Pods: Setup and connector forms share the same dialog layout. #4885
- Knowledge Pods: The three actions in a row now line up in both the list and the Pod header. #4842
- Knowledge Pods: A changed search model now stands out beside the document count and is announced on the Pod button. #4842
- Knowledge Pods: File notes show the saved file name with the reading problem. #5067
- Updates and installation: Keiko now checks for updates once a day while it stays open and shows a new version without a reload. A notice you dismissed for a version stays dismissed in your other windows. #5012
- Setup: First setup no longer mentions an optional token that it does not ask for. #5067
- Command line: Models list shows the models of the configuration file you name with --config or KEIKO_CONFIG_FILE. #5067
- Command line: Models, run and evidence accept both help flags. #5067
- Command line: The run command now prints the explanation of an explain-plan task, also with evidence disabled. #5067
- Chat and Coding Workbench: The message box is now the same in both and calmer: three lines high at rest, quiet icon buttons, Skills and Connectors directly in the row when there is room, and a shield that shows the access mode. #5012
- Coding Workbench: Location, project and branch stand in a strip above the message box, also while a task runs. In a narrow window the branch moves into the “…” menu of the strip. #5012

### Fixed

- GitHub Pod: when the answer to a save is lost but the change is stored, the form now closes as soon as the list shows it, instead of asking you to open it again. #5056
- Activity Log: Build details now show how many Python configuration files Keiko read and whether the environment supplied index settings. #4885
- Chat: Keiko now checks the selected folder and the launch folder for overlap with its data before registering a project. #4842
- Coding Workbench: Only skills from your project, from Keiko and from approved skill folders are offered, in the skill menu and to the model. A skill of your project named like one Keiko no longer offers keeps working. #3897
- Chat: A GitHub number works for issues and pull requests. Asking for an issue by its number reads the issue instead of reporting that the number was not found, and asking by a pull request’s number answers with that pull request. #5012
- Coding Workbench: In Safari, the input and its buttons stay in view when the window gets larger while a long text is being written. #5012
- Coding Workbench: An unfinished Undo or Restore now holds new requests in every window using that folder. If its record is damaged, Keiko asks you to check your files. #3012
- Coding Workbench: After a restart of Keiko, it now says why the Undo of an earlier run is no longer offered. #3012
- Coding Workbench: The approval for staging shows the line counts Git records, also for files with masked values or other encodings, and shows no numbers when it cannot count exactly. #3012
- Coding Workbench: An answer you are typing to a question stays protected while you look at another task, and closing the window or reloading asks first. #3012
- Coding Workbench: A commit or pull request request that you are editing stays in the input when a saved draft loads late. #3012
- Coding Workbench: When Keiko cannot use your saved model settings, for example because of their owner or permissions, the setup hint now says why your model is no longer activated and what to do. #5012
- Coding Workbench: A Start pressed while Keiko is still checking is no longer cancelled when the branch, model or effort only arrives afterwards, and a cancelled Start says why. #5012
- Coding Workbench: After an interrupted run, a due scheduled continuation says that it waits for your next message. #5012
- Coding Workbench: A due scheduled continuation no longer says that it waits for a current run when something else holds its start. #5012
- Coding Workbench: Comments you write on changed lines are saved with the task. They are still there after a reload, a restart, the task's next run or a look at another task, and Keiko tells you when those lines may have changed. #5012
- Coding Workbench: In a project with npm workspaces, a check of a single package now installs its dependencies where npm keeps them, at the workspace root, instead of being refused because of a missing lockfile. Package lists with braces or other special patterns still install in the package folder. #5054
- Coding Workbench: The German texts now say “anhalten” everywhere for stopping a run, as its button does. #5012
- Coding Workbench: The number key for each choice of a question is now also passed to screen readers. #5012
- Coding Workbench: The German interface now calls forking a task “abzweigen” everywhere, and the notice about switching branches names scheduled continuations like the menu does. #5012
- Coding Workbench: A locked entry in the task menu now says what has to happen first. #5012
- Coding Workbench: A file that cannot be attached because it is protected is no longer called password-protected, since the protection can also be a certificate or an old Office format. #5012
- Coding Workbench: When a project agent is not offered because it could not be read, the message now also names the project’s OpenCode configuration file. #5012
- Coding Workbench: A button in the left rail and a mark in the window list take you back to a Workbench that waits for your decision. #4931
- Coding Workbench: Keiko tells apart memory pressure reported by the operating system from little free memory, and says that it keeps checking. #4929
- Coding Workbench: When OpenCode cannot start on a Windows computer, the message now tells you what to ask your IT team. #5058
- Coding Workbench: A running task has a button to refresh its status. #5058
- Coding Workbench: A refused edit shows the reason without opening the step. #5058
- Coding Workbench: After a restart, a commit waits until verification processes from before are confirmed to have stopped, and says so. #3012
- Coding Workbench: The notice about commands on Windows appears only once when runs are restored. #5058
- Coding Workbench: On Windows, you can now undo a task’s last changes also when Keiko’s data folder has a long path. #3897
- Coding Workbench: When a task has finished and Keiko could not record the files it edited, a notice says why you cannot undo these changes, for example because the path of the data folder is too long. #3897
- Coding Workbench: A refusal by the runtime is shown once the model has been checked. #4852
- Coding Workbench: Pressing a button that checks again, such as Retry status check, keeps the keyboard focus in that window, and returns it to the button when the check fails again. #5058
- Coding Workbench: When you send an answer with a question left open, that question gets a marked edge and the keyboard focus, and screen readers name it as open. #5058
- Coding Workbench: When the disk is full, a file edit by the agent no longer cuts off the file. Keiko refuses the edit before anything is written and tells the agent why. #5012
- Coding Workbench: If Keiko ends unexpectedly in the middle of an undo or a restore, the next start tells you how many files were written and which ones were not. One button writes the rest where Keiko can be sure of a file. Files it cannot be sure of, or that somebody changed since, are left alone and named. A new request in that task waits until you have finished the undo or closed the notice. #5012
- Coding Workbench: When you answer a question and another one is waiting, the focus now stays with the next question, so a screen reader reads it. #5012
- Coding Workbench: When the MCP servers or the waiting messages cannot be read, the notice is now shown in full in a narrow window, with a clear button to try again. #5012
- Coding Workbench: A project, a location or a branch you choose right after opening the list now counts also while Keiko is still reading the workspace. Before, the choice could be lost and the list stayed open. #5012
- Coding Workbench: A project check is no longer refused with “another Coding run holds a conflicting workspace write” just because other programs start or end, or because Windows answers slowly. If Keiko still cannot prepare the check, it says so. #3012
- Coding Workbench: On Windows, Keiko no longer stops a task to ask whether a project check may run without the sandbox. Tasks already run without it there, and Keiko still asks before it trusts a project’s scripts. #4931
- Coding Workbench: On Windows, project checks now also run where PowerShell is blocked or slow. If Keiko ended during a check and cannot tell whether it has finished, the commit says why it waits and what to do. #3012
- Coding Workbench: A scheduled continuation that did its work is no longer reported as failed, also after Keiko restarted. #5012
- Coding Workbench: On Windows, project checks now read the approved scripts from the same private copy in which they run. #4842
- Coding Workbench: When Git cannot be started, for example because it is not installed, Keiko now says so instead of calling Git too old or refusing the task without a reason. #5012
- Git, Chat and Coding Workbench: Large diffs show whole-file line counts when available and mark minimum counts when the preview is incomplete. #5067
- Coding Workbench: When a request appears after a draft save fails, you can still retry saving the task draft. #4947
- Coding Workbench: After an inconclusive tool check, the button shows how long to wait before trying again. #5071
- Coding Workbench: Declining a question now shows the interrupted run as cancelled even when the two reports arrive in a different order. #5071
- Coding Workbench: In very large projects, searching the repository and listing files are no longer cut off after 30 seconds. #5012
- Coding Workbench: A click on a button of the task box, such as branch, model or mode, is no longer lost when Keiko is just reloading it and it moves under the pointer. #5071
- Coding Workbench and Files: When you restart Keiko while its page stays open, the page reads Git again once it is connected. The Workbench no longer keeps saying that your folder may not be a Git repository. #5012
- Debugging: When selecting a stack frame cannot open its file, the panel now says why and what to do, instead of only that the action failed. #5012
- Chat: A Stop sent just as your browser session is renewed now still ends a reply that is waiting for the model. #4947
- Chat: When unstaging a file would also take back staged changes you did not name, Keiko changes nothing and says why. #3012
- Chat: When the disk is full while an answer ends, the question no longer stays shown as running until you restart Keiko. Once there is space again, it is shown as ended, with the part of the text Keiko had already saved. #5002 #5067
- Chat: After a question that failed, Keiko no longer asks which of two identical drafts to keep. The question is back in the text field, and the window can be closed. #5012
- Chat: When a turn ends early after a Git or GitHub change whose outcome is unknown, the answer now lists it as sent but not confirmed and asks you to check before retrying, instead of counting it as failed. #4994
- Chat: When an answer is cut off at the model’s length limit after Keiko only looked things up, you now keep the text written so far, marked as unfinished, instead of a list of steps. #4994
- Chat: When a turn ends early after Keiko committed, pushed or changed something on GitHub, the list of what was done now names it instead of counting it as a read. #4994
- Chat: When no model is set up or the chosen model can’t answer, Keiko shows a calm hint in your language with a button to the model settings, instead of a red error in English. #4867
- Chat: The question for more context now appears in English when you use Keiko in English. #4867
- Chat: For a protected document Keiko now also names the other possible causes, a certificate or an old Office format. #4867
- Chat: In German, the voice dialogue shows its status in German. #5058
- Chat: When the microphone cannot be used or recording fails, Keiko says what to do next. #5058
- Chat: When Keiko cannot confirm your Jira sign-in, it says so and tells you where to check the connection. #5058
- Chat: When storing a new image fails, older images in the chat are no longer lost. #4947
- Chat: Feedback about reading the list of models stays visible while a new chat is created. #4974
- Chat: A long wait for the model provider is no longer reported as a full context window. #4994
- Chat: When several file passages rank equally, Keiko prefers the one in the files you selected. #4994
- Chat: Older chats are no longer missing from a page of the chat history because chats from hidden folders took their place. #5058
- Chat: Retrying a PDF preview now works after the viewer failed to load. #5058
- Chat: A model you pick while a new chat is being created is now saved with the new chat, not with the one still open. #5012
- Chat: When Keiko can no longer use an attached image, the message now says that images are kept only for a short time and for the current browser connection, so a reconnect is no longer a puzzle. #5012
- Chat: The list of questions no longer gives a question a wrong number while earlier messages are not loaded, and screen readers hear when earlier messages have loaded. #5012
- Chat: When Keiko stops unexpectedly in the middle of a reply, the part you already saw is kept and marked as unfinished. #5012
- Chat: When the clock of your computer is set back during a reply, the text you already saw is kept while you reconnect. #5012
- Chat: A spoken message is no longer lost when its model is no longer set up; Keiko keeps it until a model is available. #5012
- Chat: A file that could not be uploaded is now reported as an error with the step to retry, apart from hints about files that cannot be used. #5012
- Chat: An answer that is still running when the browser session ends is shown in the chat once it has finished, without asking the question again. #5067
- Chat: Connecting many Knowledge Pods no longer pushes the conversation out of view. #5067
- Chat: If the answer to closing or reopening a GitHub issue is lost, you can ask again. Keiko checks the issue first and asks for your approval again if it still needs the change. #5067
- Chat: A failed GitHub read says that GitHub could not be reached and suggests checking the connection. #5067
- Chat: Cancelling a private Jira prompt lets Chat finish the reply without sending the proposed change to Jira. #5067
- Chat: Keiko waits for your skill selection to load before taking a spoken question. #4994
- Chat: With sources connected, earlier messages now use the room left after the sources fit. A summary needed for one question lasts for that question alone. #5071
- Chat: Later questions read connected sources again instead of reusing stored read results. Your conversation stays as it is. #5071
- Chat: A Chat window with a connected folder, Knowledge Pod or Git comparison can be closed again when that chat no longer exists, for example after you restored your data folder. #5012
- Chat: You can disconnect one of several connected folders or Git comparisons even when another of them no longer exists. #5012
- Chat: When Keiko cannot use your saved model settings, for example because of their owner or permissions, the setup hint now says why your model is no longer activated and what to do. #5012
- Chat and Coding Workbench: Deleting a long chat, or removing a project with many chats or tasks, no longer makes Keiko pause for seconds or longer. Other chats keep answering meanwhile. #3012 #5012
- Chat and Coding Workbench: The Dictate button and the voice controls come back after you connect the browser again, without reloading the page. #5012
- Coding Workbench and Settings: The saved autonomy mode is read again once the browser is connected again. #5012
- Folder and file selection: Browse buttons become usable again once the browser is connected again. #5012
- Chat: The context reading recovers once the browser is connected again. #5012
- Coding Workbench, Settings and Editor: GitHub issue access and the workspace trust state are read again once the browser is connected again. #5012
- Coding Workbench: A large list of changes is checked in smaller parts, and you are sent to Git when Keiko cannot verify what is committed. #5012
- Coding Workbench: A busy file is named as such, with how to try the failed edit again. #5012
- Chat and Coding Workbench: The note about saved model settings is read again once the browser is connected again. #5012
- Chat: The latest typing is saved when you leave the page, even while an earlier draft is still being saved. #5012
- Chat: You can keep typing while Chat connects a file you referenced with @. #5012
- Chat: Earlier images are restored when making room for the next one fails. #5012
- Chat: Each pending approval shows again after a dropped reply or a reconnect, a review stays open across repeated reads with the time you still have, and you can stop the answer meanwhile. #5012
- Chat: A click on a model menu that moves while Keiko reloads now opens it. #5071
- Chat: The Activity Log now records why an answer used your message without extra conversation history when that history could not fit. #5071
- Chat: Keiko again summarises long conversations with GPT-5 models served through LiteLLM; the model no longer refuses the request and leaves Keiko with its rule-based replacement. #5012
- Chat: When a model’s rate limit is reached, Keiko now waits and asks for the conversation summary again instead of giving up at once. #5012
- Chat: Keiko keeps the summary a model writes even when it is wrapped in a code block, contains code, has more than ten lines or has a single entry Keiko cannot use. #5012
- Chat: Keiko now summarises long conversations also with models that refuse a fixed answer format. #5012
- Chat: Keiko now tells a model without a fixed answer format which fields to use, and no longer cuts a long summary in the middle of a sentence. #5012
- Chat: Keiko now keeps the summary of a long conversation also when you send your next message before it is ready, or when the model answers in a different shape than asked. #5012
- Chat: An older passage Keiko looks up again no longer overrides a later correction kept in the summary. #5012
- Knowledge Pods: When a pod moves to another search model, Keiko checks all new search data before it is used, and prepares again what belongs to a different model of the same name. #4887
- Knowledge Pods: While a pod moves to another search model, its card counts the finished passages, including those saved before a pause. #4963
- Knowledge Pods: When an answer needs several facts and the link between them is missing in the documents, Keiko asks the model to say so instead of guessing. #4931
- Knowledge Pods: Counts now read “1 page”, “1 passage”, “1 Pod” and “1 more job” when there is only one. #5012
- Knowledge Pods: A GitHub Pod whose access GitHub refused no longer says Connected. #3012
- Knowledge Pods: The names a screen reader or voice control uses for “Process now” and the rebuild and repair buttons now contain the words on the button. #5012
- Knowledge Pods: When a GitHub Pod card announces a problem, screen readers now hear the name of the Pod with it. #5012
- Knowledge Pods: A Pod shows how long Keiko has been waiting for a slow search model. #4885
- Knowledge Pods: Document processing shows its progress in plain words, and the list to choose a Pod is wider. #4885
- Knowledge Pods: When only some items could be added, Keiko says how many and why. #5058
- Knowledge Pods: Messages for a PDF or page that cannot be read and for a full disk say what to do next. #5058
- Knowledge Pods: The dialog for a search model change names only Pods that still use the old model. #5058
- Knowledge Pods: The Pod picker names Pods that are not ready yet. #5058
- Knowledge Pods: Errors in the technical details of a Pod are in plain words, and Keiko remembers whether you opened that section. #5058
- Knowledge Pods: Retrying an interrupted processing run continues only from progress that still matches the documents. #5036
- Knowledge Pods: A read that hangs now ends at its time limit. #4885
- Knowledge Pods: GitHub Pod forms show their errors next to the form. #4963
- Knowledge Pods: A review audit of a GitHub connection also finishes when many pull requests were updated in the same second. #4885
- Knowledge Pods: A single added file is now shown under its own name also when its folder's name has umlauts as macOS stores them, or is very long. #5012
- Knowledge Pods: A picked link that leads to a protected file, such as a credential file, is now refused when you add it instead of only when the pod is processed. #5012
- Knowledge Pods: A first reading that was interrupted stays pending, so the next refresh processes the document again. #4842
- Knowledge Pods: After an interrupted long reading, Keiko continues from the position that matches the work it had saved. #4885
- Knowledge Pods: A reading whose stored table text is missing now fails visibly instead of looking like a document without passages. #5036
- Knowledge Pods: A Pod you deleted and later restored shows up in the list again without reloading the page. #4885
- Knowledge Pods: Keiko resumes an interrupted search model change after a restart when the verified model and Pod choices still match. #4887
- Knowledge Pods: Keiko flags an index that uses another vector length or distance measure even when the model name and connection match. #4887
- Connected folders: When Keiko explains in an answer why it could not open a protected file, it no longer names only a password, since the protection can also be a certificate or an old Office format. #5012
- GitHub Pods: A screen reader names the Pod when it announces that a connection check succeeded. #5036
- GitHub Pod: When the answer to saving is lost, Keiko says that the result is unknown instead of claiming that saving failed. #4867
- Jira: Backlog drafts no longer write a generated requirement id into an issue summary, which could create the same issue again after its Knowledge Pod was added again. #5012
- Jira: Before creating a backlog draft item, or a single issue without a parent or link, on a create screen with labels, Keiko now asks when the project holds an equally titled issue written outside Keiko, and links it. You can still have it created; the approval card then says so. #5012
- Jira: Keiko asks for a review when requirement numbers tied to a document have shifted. #4947
- Jira: Keiko stops creating a draft when it finds matching tickets without its marker. #4947
- Jira: A requirement label that applies to a whole document is kept when another part of it carries a numbered label. #5012
- Git: Unstaging a renamed file now takes the whole rename back in one step, also when you ask for it in Chat. #3012
- GitHub and Jira: Behind a proxy, a read no longer fails as unreachable when the proxy has just closed a connection that Keiko kept open. Keiko sends the read once more on a new connection; a change is never sent twice. #5012
- Git: Fetch, clone and push with a GitHub connection now follow every proxy exception exactly like the rest of Keiko, also one written as `*.domain`, as an address range, or with a port. #5012
- Git: You can now unstage a file before the first commit of a new repository. #3012
- Git: You can commit, push and open a pull request right after a run finishes, while its Undo is still offered. #3012
- Git: After a crash, Keiko releases the Git lock it left itself, and says how to end one that another Git left. #3012
- Git: Cancelling a clone ends it at once. #3012
- Git: A file in conflict shows both sides. #3012
- Git: A repository you add can start and connect its own chat. #3012
- Git: When the connection breaks during a push, or the push takes too long, Keiko no longer says that the server refused it or could not be reached. It says that the answer is missing, that your commits may already be there, and that you should fetch before you push again. #5012
- Git: The notice about a repository list that could not be read, and the keyboard focus on its Retry button, now stay in place while Keiko reads the list again. #5002
- Git: When Keiko cannot create a repository in a folder, the German interface now gives the reason in German too. #4905
- Git: The Git window hides Keiko’s own files from the change list and lets you show them. #5050
- Git: Keiko asks Git to resolve an unclear tracking branch name before it offers to synchronize. #5012
- Git: A pull request is reported as created only when the server returned a valid number. #5012
- Git: If creating a repository did not complete while its dialog was closed, Keiko says so when you open it again. #4947
- Git: The branch dialog explains how to correct an invalid name, and after a duplicate name you can type a correction or press Escape. #5067
- Git: A conflict shows loading while it is read, and an empty diff is explained only after the read. #5067
- Git: Retry keeps the focus when the repository list is read again right after it failed. #5067
- Git: When Git cannot list the remotes, Keiko says that GitHub detection is unavailable, apart from the sync result. When a run lacks a verified commit, Open Git lets you publish your own. The pull request result names a missing GitHub connection. #5071
- Git: Without a GitHub connection, pushing, fetching, pulling and cloning over HTTPS now use Keiko’s proxy when your user or system Git settings name none, and Keiko’s bypass list and company certificate apply even over those settings. Keiko tells you when a push could not reach the server. #5071 #5062
- Git: When Keiko cannot read the repository before a push, it now says that nothing was sent and offers Try again, instead of asking whether the project is a Git repository. #5071
- Git: You can switch to a new branch while a finished Coding Workbench run still offers Undo. Where the switch has to wait, Keiko says so before it creates the branch and names the Undo. #5071
- Git: On Windows, a Git step right after a stopped one now waits its turn instead of being refused, and when Keiko really is too busy it says so. #5062
- Git: Pushing without a GitHub connection signs in also when your credential helper line in the Git configuration contains the password itself. #5062
- Git: When a push stops because Git is still waiting for your sign-in, Keiko now says so and what to do, instead of asking you to check the network. #5062
- Git: When one of your Git address rules leads somewhere else, the Git window names the address Keiko really connects to. #5062
- Git: A push over HTTPS from the Git window without a GitHub connection now reads your own Git settings, so your credential helper also sees settings such as `credential.useHttpPath`. #5062
- Git: A tall confirmation opens with the keyboard focus on its question, so you can read from the title before you answer. #5071
- Git: Synchronising pauses when the checked-out branch and its tracking details disagree; Retry checks both again. #5012
- Git: When fetching fails, Keiko says where to set a proxy. #5012
- Git: When switching branches would overwrite local changes or untracked files, Keiko says so and how to keep them. #5071
- Editor: Text you typed right before you closed the window, switched files or reloaded is offered again. Very long text may still be lost on a reload, and text that looks like a key is never kept. #3012
- Editor: The first workspace search takes your typing, not the open file. #3012
- Editor: A file keeps its byte order mark when you save it. #3012
- Editor: The entries of the “More file actions” menu have the size and spacing of every other menu again. #4867
- Editor: Messages about a file that changed on disk, a rename or a replace now appear in German when you use Keiko in German. #4867
- Editor: JSON and JSONC files are now shown with syntax colours. #5012
- Editor: Every file type uses Keiko's own syntax colours, also for tags, SQL texts, numbers and nested brackets. #5012
- Editor: When Git fails again after Retry, the notice stays and says that the repository could not be read. #5002
- Editor: When Keiko does not answer while you save, format, compare or rename, the message appears in your language. #5012
- Editor: Both sides of a file comparison are named in your language. #5058
- Editor: You can still cancel a verification while the trust warning is open. #5058
- Editor: A Retry in the margin of the editor stays available when a refresh fails. #4947
- Editor: With Windows contrast themes (forced colors) the code is readable again; before, the editor showed a blank white area. #5012
- Editor: With Windows contrast themes the editor now uses the colours of your theme, light or dark, so selected text, search hits and the chosen suggestion stay readable. #5012
- Editor: When your editor preferences file is cut short, Keiko keeps the damaged file and you can save your settings again. The notice that says where the file is appears after you reload the page. #5012
- Editor: Mixed line endings are kept when you edit a line and save. #5067
- Editor: For text Keiko cannot read, the preview explains how to open a UTF-8 copy. #5067
- Editor: Split becomes available when the pane has two open files. #5067
- Editor: Keiko shows a loading message while a file opens, and recovered text is there as soon as the file appears. #5067
- Editor: Text citations mark their indexed lines. Keiko explains when the source has changed. #5067
- Files: Keiko now shows the icon of a file’s type in more places, for example in the sources of an answer, Git diffs, Knowledge Pods and Workbench steps. #5012
- Files: The buttons above the file tree are always visible, not only while the pointer is over the window. #5058
- Files: Your saved selection in the file tree comes back after the start folder has been found. #4947
- Files: In German, the message about a Git read that took too long names the step. #4931
- Files: The open file stays marked when a Files window is shown again, and after the folder behind a linked path was replaced the window no longer opens the old sub-folder. A connected chat keeps that file as its context after a reload. #5012
- Files and Editor: Buttons such as Cancel and the one that closes a comparison are no longer cut off when Keiko asks about deleting, closing, reloading or restoring a file. #4867
- Models: A configuration file that only holds your proxy and certificate settings is no longer reported as not loaded. #5012
- Models: After a restore on Windows leaves your saved model settings open to other accounts, Keiko no longer replaces them; it keeps the file, says so in Settings and tells you what to do. #3012
- Models: On Windows, private files Keiko now writes belong to your account even when it was started as administrator, so a later normal start can still use them. #5012
- Settings and models: When checking a model connection takes long, the setup dialog shows the elapsed time. #4905
- Settings and models: A model check from an earlier day shows its date. #5058
- Settings and models: A connector stays signing out until it is done, also when you close and reopen its panel. #5012
- Settings and models: Keiko leaves out a sampling setting only when your model provider names that setting as refused. #4996
- Settings and models: When a model provider rejects a check for another reason, Keiko no longer treats it as a rejected model. #4994
- Settings and models: If the API key of one model is missing, your other models keep working, and the settings name the model that needs its key. #5058
- Settings: Functions that a policy switches off no longer look like an error under Languages, Debugging and Editor. #4867
- Settings: After you save a language server's settings, Keiko asks for the restart instead of reporting a degraded service. #4905 #5012
- Settings: Setup and Settings explain when Keiko cannot read an existing connection file and how to repair it. #5067
- Desktop: In Safari, a newly opened window no longer stays empty at times. #5012
- Desktop: When the disk of your computer is full, Keiko now says so and asks you to free some space where it used to report an unexpected error, also when it stops a chat answer or a chat draft cannot be saved. #5012
- Desktop: The command palette opens in the middle of the window instead of at its left edge. #4867
- Desktop: Many symbols that were typed characters are now icons and look the same on every computer. #4867
- Desktop: The Inspector window shows its content at every width instead of asking you to enlarge it. #5058
- Desktop: When Keiko finds your chats and projects damaged, it now tells you, names the place where the original file is kept and says what you can do. Before, it started empty without a word. #5012
- Desktop: When Keiko was updated while its page was open and a part can no longer be loaded, Keiko says so in that window, or in a notice when a dialog cannot open, and offers to reload. Before, the whole desktop disappeared, and Keiko blamed your keyboard shortcuts and offered to remove them. #5012
- Desktop: If an update left the sidebar or footer missing, you can keep working and reload Keiko when ready. If model setup is missing, Keiko offers a reload where setup would open. #5012
- Desktop: Closing a panel right after another tab changed the workspace now survives a reload. #5067
- Desktop: Undo opens a closed tool panel such as Coding History again. #5067
- Desktop: The empty Relationships list gives its next step in the selected language. #5067
- General: Text in the connector menu and in warnings at the message field is slightly larger. #4698
- General: Escape closes the gauge tooltip without stopping the run. #4923
- Command line: When the setting for the evidence folder is present but empty, Keiko now uses its usual evidence folder inside the folder you start it in, not that folder itself. #3620
- Command line: A dry run of removing shortcuts no longer says it cleared the record of a shortcut that is already gone; it says the record would be cleared. #5012
- Command line: The update commands show a clear result, and with --json in a form scripts can read. #5067
- Command line: Dry runs show when verification did not run. #5067
- Command line: Test generation names missing targets and stops before asking the model. #5067
- Command line: Context reports misspelled options and exits with usage code 2. #5067
- Command line: Evaluate explains verification failures and withholds a positive verdict when checks fail. #5067
- Command line: The local-state audit no longer rejects quota claims from support export numbered 100 or higher. #5067
- Activity Log: A Git read that took too long is now told apart from one that failed. #5012
- Activity Log: The log now records when a removed Workbench model choice comes back. #5012
- Activity Log: The log now shows when a Workbench run waits for a change review. #5012
- Updates and installation: When Keiko starts and has to update a long history, it now waits while that work goes on, and says so. Before, the start gave up and began again each time. #5048
- Updates and installation: On Windows, keiko repair and keiko uninstall also clean up Undo data outside the data folder, and name what they could not remove. #3897
- Updates and installation: On Windows, keiko doctor now says that it checks the Node.js it runs on, and that an npm command may use a different one. #5002
- Updates and installation: When you start Keiko while another Keiko is already working with the same data, it now says so and stops. Before, the second one interrupted the answers and tasks of the first. #5012
- Updates and installation: When an older Keiko version finds data that a newer one has already upgraded, it now says so and what to do, instead of only that it stopped. #5012
- Updates and installation: Keiko starts again when its update record is empty or damaged and no update was left unfinished. The damaged file is kept. #5012
- Updates and installation: When the disk is full or Keiko may not write to its data folder, a failed start now says so and what to do. #5012
- Updates and installation: After a start that failed because the disk was full, Keiko starts again once there is free space. #5012
- Project checks: On Linux, stopping a check while its protected environment is still starting also ends the waiting helper process. #4947
- Updates: When Keiko cannot check for updates, the command line names the source, says how to retry and returns exit code 3. #5067
- Updates: When the package source cannot be reached at the moment you install, Keiko now says so instead of reporting that the update no longer matches your installation. #5012
- Updates: An update check now says when the npm registry is unavailable or limiting requests, and when to try again. #5012
- Updates: Keiko now names a blocked proxy connection and tells you when the proxy asks you to sign in. #5012
- Updates: When GitHub Releases or your release mirror cannot provide a release, its manifest or its checksum, Keiko names that source and how to retry, in the update window and in the command line. #5012
- Updates: A download that fails while a portable update is being prepared now names the release source and says how to try again. #5012
- Command line: `keiko update check` now says why your package source gave no answer, such as an expired sign-in, missing read access or an unreachable source. #5012
- Startup and saving: Keiko explains how to restore write access when a read-only data folder blocks the start or a database write. The draft stays available for retry. #5067
- Connectors: Completed configured MCP calls with text answers show the sent arguments and the returned text. #5067
- Editor: When a check is blocked, the status bar says why if the report gives a known reason. #5012
- Editor: The editor menu opens on the first right-click or Shift+F10. #5071
- Jira: An approval names the selected sprint when Jira provides its name. #5071
- Setup: An unreadable connection setting is explained with how to repair it, and saving stays off until then. #5071
- Windows: Model activation can be saved when a long data folder pushes the temporary file past the usual path length. #5012
- Windows: Model settings saved while running as administrator belong to you, so they work after a normal restart. #5012
- Knowledge Pods: An answer that writes the source’s name into its citation, such as [1, Lastenheft], shows its sources again. #5012
- Chat and Coding Workbench: After you choose a skill from the button in the message box, the keyboard focus moves to the chosen skill instead of being lost. #5012
- Chat and Coding Workbench: In a very low window the message box shrinks to one line, so the conversation stays visible. #5012
- Coding Workbench: In a low window, a long decision card can be read to its end and allowed again; the last lines no longer stay hidden behind the answer buttons. #5012
- Coding Workbench: In a narrow window, a short approval card is shown whole again beside the taller message box, so “Allow once” can be used right away. While a decision waits, the message box rests at one line. #5012
- Chat and Coding Workbench: Closing a window no longer reports an unsaved draft while Keiko is still saving it. #5012

### Known limits

- Coding Workbench: On Windows, tasks run without a sandbox. Commands run with your Windows account’s permissions, so run only tasks you trust. #5058
- Git: Without a GitHub connection, HTTPS transfers take only the proxy, certificate authority and credential helper settings from Git’s system settings. Put client certificates, extra headers and the certificate check into your user settings. #5062
- Git: When a setting in a repository’s own Git configuration stops a transfer, the message does not name the setting. #5062
- Git window: Keiko can open a pull request for you without a Coding Workbench run, but it cannot yet change the title or description of an existing one there; change it on your Git server. #5012
- Chat: In long conversations, the summary Keiko asks the model for is built from at most 16 of the earlier messages (the first 4 and the last 12), long ones shortened, and 14,000 characters in all, and the summary itself holds at most 1,200 characters. A detail from far back or from the middle of a long message can therefore be missing. Ask about it again with the detail, or start a new chat for a new topic. #5012

## 1.15.0

### Before you update

- Stop Keiko and copy your data folder before updating. The first start upgrades the database. Keiko 1.14.x cannot open it afterwards. To go back, restore your copy. #5044

### New

- Git: You can close a repository in the Git window and return to the start page, which stays after a reload. #4967
- Git: You can remove a repository from Keiko in the Git window, with the same confirmation as in the Coding Workbench. #4967
- Connectors: Local MCP servers can now connect when Windows blocks Keiko’s process helper. Keiko explains the change once and checks which processes it can safely stop. #5047

### Improved

- Connectors: Settings explains why a check of an MCP server failed. #5047
- Connectors: The connector lists in Chat and the Coding Workbench explain why an MCP server could not start. #5047
- Connectors: Connector forms explain under the field how to correct an entry. #5044
- Settings: The first connection result shows which models new chats and search will use. #5002
- Chat: Keiko shows when it searches your documents a second time and records what the search added. #4842
- Chat: Pod searches are numbered in the answer’s steps, and Keiko explains why it stopped searching. #4838
- Chat: Keiko tells you when an answer uses earlier search results. #4842
- Chat: After a connected Knowledge Pod or collection is removed, Keiko asks you to choose another source. #4842
- Knowledge Pods: You can work on two Pods at once and see which one is still busy or needs attention. #5044
- Knowledge Pods: Keiko asks before counting the files of a top-level folder and says clearly when the whole folder is selected. #5044
- Knowledge Pods: Before a search model change, Keiko asks you to review your choices if a Pod can no longer be processed as you chose. #5044
- Knowledge Pods: Connected Pods explain why Sync cannot generate extra context for search. #5047
- Knowledge Pods: Short notices in Pod and connector forms now look and read the same way. #4963
- Git: The Workbench changes panel says which Git read failed. #5012
- Git: Controls in the Git window respond when you point at or press them, and staging labels stay together. #4967
- Updates and installation: Keiko follows startup progress on slow computers and reports readiness only after its own server answers. #5048
- Updates and installation: While a start or stop is still running, keiko status now answers and says whether Keiko may still be starting. #5048
- Coding Workbench: Keiko prepares the Java parser in the background so slow computers can reuse it across files. #5049
- Activity Log: Support can match a refused tool call to the recorded permission decision without seeing the command. #4271
- Desktop: In high contrast, the keyboard focus ring stays inside the pane dividers. #5044

### Fixed

- Coding Workbench: Undo leaves files that may contain your own edits alone unless you select them in the confirmation. #4974
- Coding Workbench: Check results now stay with the working folder that produced them. #4974
- Coding Workbench: Review keeps your notes for another try if the draft cannot take them. #5047
- Coding Workbench: If you cancel closing a task that still holds an answer, Keiko says the answer is kept and waits for you. #5002
- Coding Workbench: Keiko can use private package settings profiles linked beside their original settings file on macOS and Linux. #5049
- Coding Workbench: Python builds use the approved uv indexes even when the project names a different default. #4885
- Coding Workbench: On Windows, after an interrupted run Keiko checks again whether programs of that run are still running. #4974
- Chat: Keiko checks Jira report comments against the calculated report before posting, also in Full access. #4235
- Chat: Keiko says when a Pod search was unavailable instead of reporting that nothing was found. #4842
- Chat: Keiko explains an empty literal document search. #4838
- Chat: Keiko runs a further document search even when the model writes it in quotes or as a list item. #5049
- Chat: When a further search finds the same passage twice, the citation keeps the best match. #5049
- Chat: Keiko now explains when an approval ends before a Git push starts. #5049
- Jira and Confluence: If Confluence accepts a page or comment but confirms it incompletely, Keiko asks you to check the page before trying again. #2953
- Knowledge Pods: A Pod keeps its previous search index if a model change cannot cover the indexed passages. #5047
- Knowledge Pods: If Keiko stops during a search model change, it recovers the Pod at the next start. #4887
- Knowledge Pods: After reindexing, citations for repeated headings point to the right occurrence. #5044
- Knowledge Pods: After a partly failed indexing step, Keiko asks again only for the missing parts. #5049
- Knowledge Pods: A job stopped while passages were still incomplete shows as cancelled. #5049
- Editor: Replace across files keeps emoji and other special characters intact. #5047
- Editor: Replace honors Match whole word in both the preview and the saved file. #5047
- Editor: When you return to a folder, Replace asks for a fresh preview. #5047
- Editor: When a file operation fails, Keiko tells a failed connection apart from a failed write. #4931
- Git: If reading the repository fails after a sync, you can retry and still see the result of the sync. #5002
- Git: A summary that cannot be read is no longer shown as a merge conflict. #5002
- Git: Keiko saves your commit draft before you leave a repository, and you can remove repositories with the keyboard. #4967
- Files: The Git status line shows a calm wait while another browser must connect first. #5002
- Desktop: At high browser zoom, a narrow workspace fits the front window at your chosen zoom and restores the arrangement when you widen it. #5049
- Updates and installation: A failed shortcut installation removes the new shortcut and protects existing or edited files. #5012
- Updates and installation: Keiko stops checking open windows before it closes its storage, which prevents a crash at shutdown. #5048

## 1.14.0

### Before you update

- The first upgrade from a Knowledge Pod store older than schema 36 builds a vector index. Large stores can take longer. The Activity Log records the elapsed time. [Upgrade and rollback](docs/troubleshooting/README.md#knowledge-pods-take-longer-to-open-after-an-update). #4885
- Stop Keiko and copy your data folder before updating. The first start upgrades the database. Keiko 1.13.x cannot open it afterwards. To go back, restore your copy. #5012
- After updating, start Keiko from the Start menu on Windows or the Applications folder on macOS. Delete older downloaded Keiko folders. Clicking an older download can still start that copy. Keep your data folder. #5031

### Security

- Coding Workbench: On Windows, tasks run without a sandbox. Commands run with your Windows account’s permissions. They can read, change or delete files outside the project and reach your network shares. Run only tasks you trust. #4931

### New

- Coding Workbench: If a script changes between the start of the task and the end of a check, the summary tells you. #5012
- Coding Workbench: On Windows, Keiko can run shell commands during a task. #4931
- Coding Workbench: On Windows, you can now undo a task’s last changes when Keiko has a snapshot. #4931
- Coding Workbench: The first Windows task explains how your chosen mode controls approvals. #4931
- Coding Workbench: Keiko checks the project instructions again before each turn on Windows and macOS. #5012
- Coding Workbench: Before you undo, Keiko warns you which files may also lose your own edits. #5012
- Coding Workbench: When Keiko cannot verify the file state it needs for Restore, it tells you why. #5012
- Verification: Keiko stops before running npm if the lockfile disagrees with the project’s package declarations. #5025
- Chat: Keiko saves your unsent text so you can keep writing after a reload or restart. #5012
- Git: Reopening the Git window or restarting Keiko brings back your unsent commit summary and description. #5025
- Git: Draft pull requests list the Jira issues the task mentioned and Keiko successfully read. #5012
- Jira: If a draft could match more than one issue, you can see which issue keys to check. #5012

### Improved

- Chat: If your model cannot yet use a GitHub Pod, Keiko explains how to check the model, switch models or disconnect the Pod. #5012
- Editor: Screen readers identify the original and changed versions in the side-by-side comparison. #5033
- Editor: The buttons between the two versions in a comparison are easier to click. #5033
- Browser: Even in a narrow window, you can see when a new browser connection has to wait. #5012
- Models: The speed gauge shows how long you waited for the first words of the step it measured. #5012
- Coding Workbench: On macOS, a task can finish promptly after its last reply. #5012
- Coding Workbench: If Windows refuses to run a script needed for a check, the task summary says so. #5012
- Coding Workbench: When a new working folder cannot open, choose Retry or go back to your previous location. #5012
- Coding Workbench: If an earlier task summary still needs saving, Keiko offers it for review. #5012
- Coding Workbench: History shows when Keiko started shortening the conversation for the model and how it ended, even after the task finishes. #5012
- Coding Workbench: If company policy blocks a PowerShell launcher, Keiko knows how to call the matching Windows command file. #4931
- Coding Workbench: When a project check cannot start, Keiko explains what stopped it. #5012
- Coding Workbench: You can reopen recent tool details after closing the preview. #5012
- Coding Workbench: If a question closes while you type a custom answer, you can finish it in the message field. #5012
- Coding Workbench: While a draft still needs saving, Keiko keeps its window available for editing. #5012
- Coding Workbench: You can recover earlier requests in a task and its preview even if you have since sent the same words again. #5012
- Coding Workbench: You can cancel Start while Keiko checks the selected folder. #5012
- Coding Workbench: If Keiko cannot identify the previous working folder, it asks you where to continue. #5012
- Coding Workbench: Reconnect waits for you to choose the verified checkout. #5012
- Coding Workbench: You can still pause, resume or stop the earlier task while choosing where to start a new one. #5012
- Coding Workbench: On Windows, you can start a task without choosing a separate sandbox setting for each project. #4931
- Coding Workbench: In a narrow window, the task name stays readable and the actions move to the next line. #5002
- Coding Workbench: The message line stays visible while a decision is waiting. #4994
- Knowledge Pods: Reopening the window brings back the last Pod if it still exists. #5012
- Knowledge Pods: Pods fed only by connectors hide the button for resuming a file on disk. #5012
- Knowledge Pods: Chat can use more of each passage when there is room in the answer. #5012
- Knowledge Pods: Keiko directs you to Sync when a Pod fed only by a connector needs an update. #5012
- Knowledge Pods: You can pause a connector Sync after a reload or from another Pod window. #5012
- Knowledge Pods: When you change the search model, Keiko retries a Pod that changed during the switch. #5012
- Knowledge Pods: When a source passage is shortened, Keiko suggests opening the document to read it in full. #5012
- Knowledge Pods: Refreshing several large documents uses less memory. #4885
- Knowledge Pods: You can open a Pod and ask questions while another process is writing to its data. #4885
- Knowledge Pods: The Pod list reads progress faster when there are many Pods. #4885
- Knowledge Pods: When you change the search model, each Pod clearly labels the option to delete it. #4842
- Activity Log: Routine limits now appear as information, and the summary counts every dropped report. #2098
- Connectors: Signing in to an MCP server uses the proxy and company certificate file set for your gateway. #5012
- Updates and installation: If the installed launcher is missing, Keiko tells you how to reinstall it. #5031
- Updates and installation: Opening the 1.14.0 download starts the installed copy if it is already as new or newer. #5031
- Updates and installation: Opening a newer download updates your installation before it starts. #5031
- Updates: The database upgrade keeps your chats, drafts and coding history. #5012
- Git: A successful commit clears the message you submitted. #5025
- Git: The toolbar wraps to fit a narrow window. #5033
- Git: You can scroll through a long list of branches inside the window. #5033
- Git: Button borders stay visible in Windows high contrast mode. #5033
- Git: Merge previews explain in English and German what is holding up a pull request. #5033
- Git: After a merge attempt, Keiko explains the result and what to do next in English and German. #5033
- Git: When a merge needs an authorized Code task, Keiko explains why and links to the pull request. #5033
- Desktop: If a window is too small to use, you can make it fit again with the mouse or keyboard. #5033
- Jira: When Keiko confirms an existing issue, the draft shows you which one it found. #5012
- Jira: Draft cards tell you whether to check the connection or decide which issue to use. #5012
- GitHub: You can see when an action on a result is still in progress. #5012
- Projects: Keiko uses the proxy and company certificate file from your gateway when reading a code repository. #5012

### Fixed

- Knowledge Pods: If a connector temporarily cannot read an item, its previous text stays searchable. #5012
- Knowledge Pods: If the Pod you had open is gone, Keiko returns you to the list. #5012
- Knowledge Pods: A full source check clears an earlier interruption so the Pod can answer again. #5012
- Knowledge Pods: If a file returns during a repository refresh, Keiko keeps the current copy until it finishes reading the file again. #5012
- Knowledge Pods: If the search model changes during your question, Keiko asks you to ask again so it can search the current index. #5012
- Knowledge Pods: If reading an unchanged file produces no text, the previous text stays searchable. #5012
- Knowledge Pods: A temporary failure to reread a file keeps the previous copy available for search. #5012
- Knowledge Pods: If a manual page is temporarily unavailable, you can still search the previous copy. #5012
- Knowledge Pods: You can reconnect a source you moved to a different approved folder. #5012
- Knowledge Pods: If saving a page fails, Keiko can continue from the last page it saved. #5012
- Knowledge Pods: Keiko stops retrying after repeated interruptions at the same point. #5012
- Knowledge Pods: Pausing, cancelling or shutting down keeps the count of earlier failed attempts. #5012
- Knowledge Pods: Clearing indexed Jira or Confluence documents keeps the approved connection. #5012
- Knowledge Pods: If Sync is waiting for a search model change, Keiko tells you how to continue. #5012
- Knowledge Pods: Retrying one Pod keeps the reasons other Pods could not use the search model. #5012
- Knowledge Pods: When a document is too long to open, a follow-up search can still cite the passage it found. #5012
- Knowledge Pods: When Keiko can read only part of a scanned document again, it keeps the earlier text available. #5012
- Knowledge Pods: Continue resumes the job shown in the overview when two jobs started at the same time. #5002
- Knowledge Pods: Looking at the search model change no longer cancels a running indexing job. #4885
- Knowledge Pods: A code block inside a source passage no longer breaks the passage in answers and citation checks. #4887
- Knowledge Pods: A Pod’s details no longer mix counts from before and after a running job. #5002
- Knowledge Pods: A manual refresh reports page changes only when they take effect, including pages removed during a partial refresh. #5012
- Knowledge Pods: The list still opens when one Pod has damaged progress data. #4885
- Knowledge Pods: When a search model stops processing a Pod, Keiko no longer guesses that the connection is the cause. #4885
- Knowledge Pods: Continue keeps the keyboard focus while the Pod resumes and hands it to Pause. #5002
- Coding Workbench: On Windows, Keiko can use the project’s approved agent instructions in Markdown. #5012
- Coding Workbench: On Windows, Keiko can load the project’s approved commands. #5012
- Coding Workbench: On Windows, Keiko can load the project’s approved skills. #5012
- Coding Workbench: Your unsent instructions survive a restart even if Keiko can no longer find the task. #5025
- Coding Workbench: Your instructions stay in the message field while Keiko reopens the task. #4491
- Coding Workbench: New task remembers your click while Keiko checks the workspace. #5025
- Coding Workbench: Send waits until the new task is open, so your request goes to the right task. #5025
- Coding Workbench: Start waits for the task’s working folder to open. #5012
- Coding Workbench: Keiko waits for your New task decision before reopening a remembered workspace. #5012
- Coding Workbench: Keiko remembers your choice when two paths lead to the same checkout. #5012
- Coding Workbench: While Keiko checks your working folder, your draft stays with the location you selected. #5012
- Coding Workbench: Send keeps your draft in the message field while an earlier task is waiting for your decision. #5012
- Coding Workbench: If you switch branches outside Keiko, it asks before continuing on the new branch. #5025
- Coding Workbench: The first click opens the menu even when loading moves the button. #5025
- Coding Workbench: Keiko tells you when there are no models to choose from. #5025
- Coding Workbench: On a standard Windows desktop, Keiko can run local npm project checks. #4931
- Coding Workbench: Windows project checks recognize folder paths written with backslashes. #4931
- Editor: Replacing text across files preserves the line endings of the text you leave in place. #5025
- Editor: When you change the replacement text, Search asks for a fresh preview. #5025
- Editor: Search checks the file against the preview before inserting new text. #5025
- Editor: The preview now places replacements on the right lines in files with Windows line endings. #5025
- Editor: You can preview a replacement even when the changed text fills most of a large file. #5025
- Editor: If the search model changes while the editor is looking for passages, Keiko leaves out the outdated results. #4885
- Editor: Replace across files leaves a file that is too large out of the preview. #5002
- Connectors: Requests now use the proxy configured for your gateway. #5012
- Connectors: Keiko uses your company certificate file when your gateway requires it. #5012
- Connectors: Your choices stay visible while the list refreshes. #5012
- Connectors: Keiko waits for confirmation before accepting a new selection. #5012
- Chat: If a send fails after you start a new draft, you can recover the question that failed to send. #5012
- Chat: If you start typing before a saved draft arrives, Keiko keeps both texts. #5012
- Chat: Restoring a draft keeps its spaces and line breaks. #5025
- Chat: When you press Stop, the question you sent stays in history. #5012
- Chat: Stopping a reply keeps a newer unsent draft even when it repeats the question word for word. #5012
- Chat: You can read the partial answer again after you stop a reply. #5025
- Chat: You can reopen the part of an answer that arrived before the connection broke. #5025
- Chat: Keiko tells you when it could not read the GitHub Pod you chose for an answer. #5012
- Files and Editor: Clearing a suggested folder leaves the field empty. #5025
- Buttons: You can still read a delete button’s label when the pointer is over it. #5033
- Buttons: The main button of the GitHub Pod form stays visible in Windows high contrast mode. #4905
- Git: If the server cannot confirm the merge methods, Keiko explains why the list is unavailable. #5033
- Git: When a merge method disappears, Keiko asks you to preview again and clears the message when the new choices arrive. #5033
- Git: Opening Merge during loading fills in missing repository and branch names without overwriting what you typed. #5033
- Git: The push confirmation and toolbar agree on how many commits Keiko can verify. #5033
- Git: After Fetch finds that a remote branch was deleted, Keiko offers a regular push to recreate it. #5033
- Git: Screen readers announce a blocked action immediately. #5033
- Git: Previewing a second pull request keeps the first merge result with the right pull request. #5033
- Git: Diff and blame tell you when Git cannot read the repository. #4947
- Git: Confirmation dialogs focus Cancel as soon as they open and keep the focus when reopened quickly. #5039
- Settings: Reopening Settings keeps a server sign-in or cancellation in progress. #5012
- Activity Log: You can see how many passages Keiko kept after a text recognition failure. #5012
- Activity Log: When Keiko cannot read an error report from the browser, it records a warning without saying that logging is unavailable. #2098
- Verification: Keiko uses your gateway’s proxy to read packages from the project registry. #5012
- Desktop: In high contrast, the active workspace and the history item under the pointer are easier to identify. #4842
- Updates and installation: The npm package page links to the guide and pictures of the version you installed. #4887

### Known limits

- The Coding Workbench has been tested on a Windows 11 virtual machine with emulation. Testing on a physical x64 PC is still pending. #4931
- A new browser must wait during a shell task and briefly afterwards. You can continue in an already connected browser. #5012

## 1.13.0

### Before you update

- Stop Keiko and copy your data folder before you update. The first start of this version upgrades the database, and Keiko 1.12.x cannot open it afterwards. To go back, restore the copy. #5028
- If you use the downloaded app, open Keiko from the Start menu on Windows or from Applications on macOS after the update, and delete older downloaded Keiko folders. A downloaded 1.12.0 copy can still try to start itself, and it cannot open the upgraded database. #5012

### New

- Coding Workbench: On Windows, the Coding Workbench now works with OpenCode's own file tools and Keiko's search, inside Keiko's sandbox where Windows can start it. #5028
- Coding Workbench: On Windows, a project's own agents, commands and skills are now used. Before, Keiko used them only on macOS. #5028
- Git: You can push a branch from the Git window without starting a Coding Workbench run. #5025
- Git: You can open a pull request from the Git window after you have reviewed its repository, server, branch and head commit. #5025
- Git: The Coding Workbench uses the company GitHub server connected through Knowledge Pods to open issues, manage pull requests, read checks and reviews, and merge. #5025
- Git: Pull requests and merge previews in the Git window use the repository's existing Knowledge Pods connection. #5025
- Git: An administrator can switch off pushing and new pull requests from Keiko with `KEIKO_GIT_PUSH=off`, in the Git window, in Chat and in runs. #5025

### Improved

- Coding Workbench: Keiko now runs OpenCode 2.6.7. #5028
- Coding Workbench: In a folder that is not a Git repository, Keiko says that there is no list of changed files. #5028
- Git: The Git window has a new layout that matches the rest of Keiko. #5025
- Git: Push confirmations show the head commit and list the outgoing commits when Keiko can verify them. #5025
- Git: Keiko shows the pull request number when the pull request was created and the check that follows is still pending. #5025
- Git: The Git window explains pull request readiness and merge results in English and German. #5025
- Git: Pull request notices say when a request stopped before it was sent, and when branch information cannot be read or the connection needs access to the repository. #5025
- Git: Approvals in the Coding Workbench and for merges show which GitHub server receives the action. #5025
- Git: Keiko points you to Knowledge Pods when an action needs a company connection that is missing. #5025
- Chat: Where “Live Files” would change nothing because the connected sources are already used together, the choice is greyed out and says why. #4987
- Settings and models: On Windows, the MCP settings now say that local MCP servers run outside the sandbox, with your user rights. #5028
- Updates and installation: A Keiko shortcut reopens the project and data folder it was created for, and explains how to replace a shortcut whose folder is missing. #5021
- Updates and installation: On Windows, `keiko status` and `keiko repair` say that a shortcut made by an earlier version for the JavaScript entry may no longer start Keiko, and how to replace it. #5021
- Updates and installation: Keiko keeps launcher records it cannot read and tells you how to recover them. #5021
- Updates and installation: Keiko tells you when another start, repair or uninstall is using your launcher records. #5021
- Updates and installation: Removing a shortcut from a linked project or data folder says to use the real folder. #5021
- Updates and installation: Removing the Windows gateway service explains the approval wait and how to stop waiting. #5021
- Updates and installation: On Windows, `keiko uninstall` no longer removes the machine-wide runtime gateway service and says that it stays. To remove it, run `keiko gateway-service uninstall` before you uninstall Keiko. #5021

### Fixed

- Coding Workbench: Stopping a run on Windows keeps the proof that the run was cleaned up when a remaining process belongs to another program. #5028
- Coding Workbench: Stopping a run no longer shows a false Undo warning. #5028
- Coding Workbench: The branch and “Work in” menus stay open while the Workbench finishes a temporary change to its workspace. #5028
- Coding Workbench: After `/init` or an edit to AGENTS.md, the next turn uses the updated repository instructions. #5028
- Knowledge Pods: When an image cannot be recognized during an update, Keiko keeps the previous text and tries again on the next update. #5018
- Knowledge Pods: A large PDF whose reading keeps ending the process is given up after a few attempts, until the file or the reader changes. #5018
- Git: Fetch in the pull request notice refreshes the origin when the branch on the server has moved. #5025
- Git: Fetch removes the tracking of a branch that was deleted on the server, for usual remotes. #5025
- Git: After the remote address changes, Keiko hides the old count of outgoing commits until it can check the new destination. #5025
- Updates and installation: On macOS and Linux, `keiko doctor` flags a project command on PATH that points to a different program. #5023
- Updates and installation: On Windows, `keiko doctor` shows the portable installation on PATH also when an old npm package is still beside it. #5023
- Updates and installation: When the version on disk differs from the running one, `keiko doctor` shows both and recommends a restart if the installed one is newer. #5023
- Updates and installation: When `keiko uninstall` cannot remove a Memory database, it keeps the Memory key, so the database stays readable. #5023
- Project checks: On a damaged installation on Windows, `keiko verify` reports “Not checked” instead of a loader error. #5021

### Known limits

- On Windows, Coding Workbench runs have no shell, and there is no Undo. #5028
- After you create a branch in the Git window, reload the page before you continue in the Coding Workbench. #5025
- Git: A push from Keiko runs neither a pre-push hook nor Git LFS, so files in Git LFS are not uploaded. Push such repositories with your usual Git program. #5025
- On Windows, while a project check runs without the sandbox, Keiko connects no new browser. Continue in the browser that is already connected, or wait. #5028
- On Linux, Keiko from npm has no Coding Workbench; it runs on Windows (x64) and macOS. #4974
- On Windows, the first Workbench task after Keiko starts can take about 5 seconds longer to begin than in 1.9.1. This was measured for 1.10.0, on average about 23 instead of 19 seconds with five Workbenches starting at once, and not again since. #4931
- Jira: Keiko does not send a move to the status an issue already has, unless it sets fields, so a workflow step that only runs an automatic action on that status does not run. #5006
- On Windows without a container runtime, `keiko verify` checks a private copy of the project: files a build writes are not kept. #4842
- When you change the model for new Chats in another browser window, Settings shows it only after you open or reload Settings again. #4842

## 1.12.0

### Improved

- Coding Workbench: When you paste a file where none can be attached, Keiko now names the file and says that it was not attached. #5010
- Git: When you choose Retry, the message stays in place while Keiko reads again, and the keyboard focus is kept. #5009
- Git: The merge form uses the same controls and text sizes as the rest of Keiko, and fits narrow, zoomed and high-contrast windows. #5009
- Git: Keiko stops an unfinished read of a repository when the Git window asks for a newer one or you close the browser page. #5009
- Editor: When you retry the Git marks beside the lines, the Retry button stays in place while Keiko reads again. #5009
- Updates and installation: `keiko doctor` now also lists the Keiko installs and launch shortcuts it can find from PATH, the current folder and its own records, and says which are out of date or need repair. #3618 #5016
- Updates and installation: The Update window shows every section of the release notes with its number of entries, and links to the full notes. #5016
- Updates and installation: `keiko repair` explains damaged or unreadable installation records, names a link that stops it from reading a portable installation, and removes records of missing shortcuts while keeping shortcuts that need your attention. #5016
- Start and stop: `keiko status` now reports the address of the Keiko that is actually running and checks its diagnostics there, also when you pass another port. #5016
- Start and stop: The notice that error reports may be incomplete is now a calm hint instead of a red alert. #5016
- General: At 400% zoom and in narrow windows, dialogs stay reachable, the connect handles of windows are easier to hit, and dividers show the keyboard focus in high-contrast mode. #5010

### Fixed

- Chat: The Chat History shows the chats of every folder and names the folder on each row. Before, it listed only the folder you opened last. #5008
- Chat: In the Chat History you can also search by folder name, and a history that could not be loaded says so and offers Retry. #5008
- Chat: Text you type while an older unsent message is being restored is kept. Before, it could vanish, and Send sent the older message. #5006
- Chat: A sent picture that is no longer available keeps its picture color instead of turning grey. #5010
- Coding Workbench: A new task no longer starts in the previous task's worktree when its own is not ready. Keiko holds the start until you choose Retry or Use the previous one. #5015
- Editor: A failed or blocked check stays in the status bar until you close it or start the next check. Before, it vanished after a few seconds. #5010
- Editor: In the German interface, the check status in the status bar is now in German. #5010
- Git: A large change is shown again when Git converts line endings. #5009
- Git: A comparison that is not available says so. Before, it looked like an empty change. #5009
- Git: You can scroll a long list of repositories back to its top. #5009
- Git: Keiko leaves out a last sync time that lies more than a day in the future. #5009
- Git: In the German interface, the merge strategies are now named in German. #5009
- Git: A missing pull request, issue or file on GitHub is no longer reported as a repository your token cannot reach. #5006
- MCP servers: A declined write action is shown as not performed, not as an unconfirmed result. #5006
- Jira: Moving an issue to the status it already has is no longer reported as uncertain. #5006
- Jira: A draft with an Epic and issues under it is no longer refused when the issue template names the parent field by its name. #5006
- Jira: When an issue already exists from an earlier draft, the result card no longer shows an instruction meant for the model. #5006
- Updates and installation: Uninstalling now also removes files Keiko had left behind, such as empty folders it created, and keeps your own files. #5016
- Project checks: On Windows, `keiko verify` no longer waits up to half an hour when another program stands in place of Keiko's sandbox helper. After about a minute it stops and says what to do. #5006
- Start and stop: Starting Keiko from a different spelling of a known folder keeps the time the project was last opened. #5016

### Known limits

- On Linux, Keiko from npm has no Coding Workbench; it runs on Windows (x64) and macOS. #4974
- On Windows, the first Workbench task after Keiko starts can take about 5 seconds longer to begin than in 1.9.1. This was measured for 1.10.0, on average about 23 instead of 19 seconds with five Workbenches starting at once, and not again since. #4931
- In the Git window, pushing a branch and creating or changing a pull request work only while a task is running in your first Coding Workbench window, and only in the folder of that task. After the task has ended, push with your usual Git program. #4931
- Jira: Keiko does not send a move to the status an issue already has, unless it sets fields, so a workflow step that only runs an automatic action on that status does not run. #5006
- On Windows without a container runtime, `keiko verify` checks a private copy of the project: files a build writes are not kept. #4842
- When you change the model for new Chats in another browser window, Settings shows it only after you open or reload Settings again. #4842

## 1.11.0

### Before you update

- Stop Keiko and copy your data folder before you update. The first start of this version upgrades the database, and Keiko 1.10.x cannot open it afterwards. To go back, restore the copy. #4931

### New

- Chat: While an answer is written, the line from a connected source moves only when that source delivers something, so you can see where the answer draws from. #4931
- Coding Workbench: On macOS, before you allow an edit you see the exact change, file by file, and can open it large; a change that cannot be shown can only be denied. #4931
- Coding Workbench: On macOS, the approval also says when something is hidden or cannot be shown, names deletions, and asks about deleting a task workspace folder as its own question. #4931
- Coding Workbench: A commit proposal lists the checks Keiko ran that passed on exactly these changes, with the package folder of each. #4931
- Knowledge Pods: You can drop a Knowledge Pod on a chat or editor to connect it; where that does not work, Keiko says why. #4931
- Settings and models: If your model gateway uses a company certificate, you can add it while you set up a model; Keiko trusts it only for that one address and you can remove it again. #4931

### Improved

- Chat: Long answers keep appearing while they are written, also after lines with a colon, a link or a bracket. #4885
- Chat: Limits on connecting sources are shown as something to do, not as a failure, and the notice stays until you close it or the step succeeds. #4974
- Chat: A file that was left out of a message is shown as a warning beside the message box instead of as an error. #4974
- Chat: When a conversation is too long for the model, Keiko also suggests starting a new chat. #4931
- Chat: The Regenerate button no longer looks like a Stop button, and error titles follow the language of the window. #4974
- Coding Workbench: The list of repositories says what it is still reading and no longer calls your own project unavailable or closes by itself. #4931
- Coding Workbench: A conversation that has grown too long is named as such; Keiko shortens its history and goes on, and if that is not enough it suggests a new coding task. #4931
- Coding Workbench: On Windows, when a run does not use a project's agents, commands or skills, Keiko now names them and says what you can do. #4974
- Coding Workbench: On macOS, when a project's agent runs on another model than it asks for, Keiko now says so and what you can do. #4974
- Coding Workbench: The button that approves a request is now called "Allow once". #4931

### Fixed

- Chat: An answer cut off at the model's length limit is kept and marked as unfinished, and where no sources are connected you can continue it with one click. #4885
- Chat: A question sent right after you changed the connected sources is no longer refused; it waits for the change and is then sent. #4931
- Coding Workbench: Time a run is paused, or waits for you to trust project scripts or to allow a run without the sandbox, no longer counts against its time limit. #4883
- Coding Workbench: A run that keeps asking after its budget is used up now ends and names the budget. #4905
- Coding Workbench: A Build run that changed nothing and used no tool says so also in the history. #4931
- Coding Workbench: On macOS, a refused undo says why no file changed. #4931
- Coding Workbench: On Windows, where there is no Undo, Keiko now says so after a turn that changed files. #4931
- Knowledge Pods: The re-index offered after an update now moves a pod to your current search model, so it can answer again. #4885
- Knowledge Pods: A review of a very long document without line breaks no longer slows Keiko down. #4947
- General: After Keiko restarts, the workspace and relationship views reconnect together instead of each showing its own refusal. #4905

### Known limits

- On Linux, Keiko from npm has no Coding Workbench; it runs on Windows (x64) and macOS. #4974
- On Windows, the first Workbench task after Keiko starts takes about 5 seconds longer to begin than in 1.9.1: on average about 23 instead of 19 seconds, measured with five Workbenches starting at once, on the same five Windows 11 test computers with 1.9.1 and 1.10.0 (19 runs). The cause is not proven yet. #4931
- In the Git window, pushing a branch and creating or changing a pull request work only while exactly one Coding Workbench task is running, and only in the folder of that task. After the task has ended, push with your usual Git program. #4931
- On Windows without a container runtime, `keiko verify` checks a private copy of the project: files a build writes are not kept. #4842
- When you change the model for new Chats in another browser window, Settings shows it only after you open or reload Settings again. #4842
- Chat: The chat history lists the chats of one folder only, normally the folder you opened last. Chats of your other folders are missing from the list, but they are not deleted. #5002

## 1.10.1

### Before you update

- If you used Keiko in a project folder before, it asks once whether to use that folder's `.keiko`. Answer yes if the folder is yours. Updating and restarting inside the app does not ask. #5003
- Scripts and other unattended starts that use the `.keiko` of a project folder now stop with a message. If the folder is yours, run the command once there with `--trust-folder`; Keiko then remembers the folder on this computer. #5003
- If `.keiko` in a project folder is a link, Keiko's commands now refuse it. Put a real folder in its place, or remove the link. #5003

### Security

- Several security gaps of earlier versions are closed. Update.

### Fixed

- An empty `KEIKO_STATE_DIR` now counts as not set: `keiko repair` and `keiko uninstall` no longer treat the current folder itself as Keiko's data folder. Found by HendrikD2005. #3620

### Known limits

- Chat: When an answer reaches the model's maximum answer length, Keiko can show an error instead of keeping the part already written. Ask for a shorter answer, or ask for it in several parts. #4974
- Chat: The chat history lists the chats of one folder only, normally the folder you opened last. Chats of your other folders are missing from the list, but they are not deleted. #5002

## 1.10.0

### Before you update

- If you start Keiko with `--ui-db`, keep that database file in a folder of its own. Keiko now treats this folder as its own data and opens no project inside it or around it, not even one you have opened before. This does not apply when the folder is your home folder or contains it. #4887
- If the `logs` folder in Keiko's data folder is a link, remove or rename the link: `keiko start` and `keiko ui` now say so and do not start; before, Keiko started without logs. #4931
- If a script of yours reads the exit code of `keiko verify`: a check that was refused before it could run now ends with 3 instead of 1. The code 1 still means that a check failed or that the project could not be used. #4842
- On Windows, the checks of `keiko verify` now run without network access where a container runtime or the Windows sandbox runs them. A check that needs the network fails there. #4842
- Scheduled continuations of the Coding Workbench on Windows: where the Windows sandbox does not start, they now wait until you have allowed runs without it. To allow it, start a run and answer its question, once after each start of Keiko. #4931

### Security

- Several security gaps of the earlier version are closed. Update.

### New

- Coding Workbench: On Windows, when the Windows sandbox does not start, the Coding Workbench now asks before a run works without it. Nothing starts before you answer, and a yes counts for all windows until Keiko is started again. #4931
- Coding Workbench: On Windows, when only the project checks of a run would have to work without the Windows sandbox, the Coding Workbench asks about them separately. The run waits for your answer, and after a no it goes on without these checks. #4931
- Coding Workbench: If another window has already allowed these checks and one of them has started, a notice after your no says that this one is not stopped. #4931
- Coding Workbench: When a turn that changed something has finished, the summary now says from Git itself whether Keiko made a commit in this turn, with its number and branch. #3904
- Coding Workbench: The summary also counts the files that are not committed, and says how many of them were not committed before the turn either. #3904
- Knowledge Pods: A change of the search model that ended without finishing can now be discarded with "Discard this change". #4842 #4885 #4887
- Project checks: A project check that waits for its turn can now be cancelled. Before, the cancellation took effect only when the check's turn came. #4842 #4905

### Improved

- Coding Workbench: The task menu now shows how many scheduled continuations are planned, without opening it. #4947
- Coding Workbench: When the scheduled continuations cannot be read, the Coding Workbench says so in the window itself and offers Retry. #4947
- Coding Workbench: When the approved skills cannot be read, the Coding Workbench says so in the window itself and offers Retry. #4947
- Coding Workbench: When a failed check holds back a commit, the commit card names the package folder in which the check failed. #4931
- Coding Workbench: A command that ended with an error code is no longer shown in red; the code itself says it. #4842
- Coding Workbench: On a computer without a coding runtime, the message now says that the Coding Workbench runs on Windows (x64) and macOS, instead of asking for a package that does not exist. #4974
- Coding Workbench: When the check of a model found that it cannot call tools, the message says so and suggests another model. #4951
- Coding Workbench: When Keiko's worktrees are on a drive the Windows sandbox cannot use, the message now says that the new folder must be inside your user folder and that existing data is not moved. #4931
- Git: The check list in a pull request now names the package folder each check ran in. #4931
- Knowledge Pods: While the search model is changed, a bar shows the progress of the pod that is being processed. #4842 #4885 #4887
- Knowledge Pods: Before a change of the search model starts, Keiko says that it is checking the new model. #4842 #4885 #4887
- Knowledge Pods: When you try an unfinished change of the search model again, Keiko keeps what was already processed, as long as the model and its connection are the same. #4842 #4885 #4887
- Knowledge Pods: A change of the search model that was interrupted, for example by a restart, is shown as not finished and no longer as a failure. #4842 #4885
- Knowledge Pods: A pod that Keiko may not process during a change of the search model, because of its settings or a source it cannot read, is shown as not processed and no longer as failed. #4931
- Knowledge Pods: A pod that changed while the search model was being changed is shown as not finished and no longer as failed. #4931
- Knowledge Pods: The warning before you delete pods during a change of the search model now also says how many documents they hold. #4842 #4885 #4887
- Knowledge Pods: When a pod could not be deleted during a change of the search model, Keiko names it. #4842 #4885
- Knowledge Pods: When Keiko refuses to start a change of the search model, it says why in your language. #4842 #4885 #4887
- Knowledge Pods: A pod whose settings keep its content on this computer can now be left as it is when other pods are repaired; before, deleting it was the only way. #4842 #4885
- Knowledge Pods: Documents that the search model did not take are shown as not processed and no longer as failed files. #4885 #4887
- Settings and models: Settings now names the model a new Chat starts with. #4842 #4931
- Settings and models: "Deactivate" now says that Chat and coding runs stop using the model until you activate it again. #4842 #4931
- Settings and models: Screen readers now read the model groups in Settings as headings with their own lists. #4842 #4931
- Settings and models: Screen readers now read the chosen reranker with its button. #4842 #4931
- Updates and installation: On Linux, Keiko installed from an archive now says that archives are no longer published and how to go on with npm. #4887
- Project checks: On Windows, `keiko verify` can now check a project without a container runtime. It uses the same Windows sandbox as the other project checks. #4842
- Project checks: On Windows, when `keiko verify` could not run a check, it now says "Not checked" and, where Windows blocks it, which program your IT has to allow. #4842
- Project checks: On Windows, Ctrl+C during `keiko verify` now counts as not checked, and Keiko still removes its private copy of the project. #4842 #4947
- Project checks: When Keiko cannot confirm the Node.js for isolated project checks on Windows, the message now also says what to do after your IT has allowed it. #4931
- Project checks: The help of `keiko verify` now explains its exit codes. #4842
- General: A window title that does not fit now shows its full text when you point at it. #4894
- General: In a narrow window, the list and the details of Relationships now stand one above the other. #4894
- General: Long paths and ids in Relationships now wrap instead of pushing the text out of view. #4894

### Fixed

- Chat: After you connect the browser again, a Chat window that could not load loads by itself. #4931
- Chat: The model you choose in a Chat is remembered for new Chats at once, not only after the next answer. #4905
- Chat: The model you chose for new Chats is no longer replaced while it is not available for a time. #4905
- Chat: In a window without an open Chat, a model you choose while a new Chat is being created is kept for that Chat. #4849
- Chat: With Keiko open in several browser tabs, an answer that has to wait for a free connection now starts sooner; before, it could wait for several seconds. #4951
- Chat: The context bar stays visible with the high-contrast colours of the system. #4842
- Coding Workbench: When the model you chose is no longer offered, the Coding Workbench asks you to choose another one; before, it changed to another model without a word. #4951
- Coding Workbench: A model you chose stays selected also when it is not activated or its check failed, and its notice says what to do. #4951
- Coding Workbench: When your saved model cannot be read for a moment, the Coding Workbench reads it again and no longer keeps another model until you reload. #4951
- Coding Workbench: When no model is selected, the message asks you to choose one instead of naming a button that is not there. #4931
- Coding Workbench: A task no longer ends after a wait of more than 30 minutes when its model needs its earlier thoughts back. #4931
- Coding Workbench: With such a model, a task also goes on after a restart of Keiko and with your second message; Keiko passes on the earlier steps as text where the thoughts are gone. #4931
- Coding Workbench: A tool call that Keiko could not read is shown as failed and no longer as done. #4931
- Coding Workbench: A failed check stays shown as failed when an earlier start of the same check passes only afterwards. #4905
- Coding Workbench: A failed check also counts when Keiko could not save its report; before, the task could end as successful. #4931
- Coding Workbench: Undo no longer takes back files that a project check of an earlier turn wrote. #4931
- Coding Workbench: The message that a comparison took too long goes away when you choose another file or the comparison arrives. #4931
- Coding Workbench: Text you typed is no longer erased when your workspace could not be read. #4970
- Coding Workbench: On Windows, a run no longer fails to start because another run is starting at the same time. #4931
- Coding Workbench: When the browser has to be connected again, the scheduled continuations show this step instead of an error. #4931
- Editor: Typing, deleting and typing the same text again quickly on a busy computer no longer loses letters. #4931
- Files: After you connect the browser again, the folders and the file preview load by themselves. #4931
- Files: While the browser is not connected, Files says so once, instead of showing an error at every folder. #4931
- Knowledge Pods: Two refreshes of the same pod now run one after the other, so an older one no longer overwrites the result of a newer one. #4885
- Knowledge Pods: A pod whose processing was broken off can be processed again without restarting Keiko. #4885
- Knowledge Pods: A page of an online manual that could not be processed is tried again at the next refresh; before, it counted as unchanged. #4885
- Knowledge Pods: When the new text of a document from a connected source could not be processed, the document keeps the title that belongs to its stored text. #4885
- Knowledge Pods: A sync that you stopped before it found anything to process is now reported as cancelled. #4885
- Knowledge Pods: A refresh that failed or was stopped no longer makes a pod count as moved to a new version of the search model while its content is still on the old one. #4885
- Knowledge Pods: Refreshing unchanged documents during a change of the search model no longer throws away what the change has already processed. #4885
- Knowledge Pods: When the search model cannot be reached, the pod names this as the reason and no longer blames its documents. #4885
- Knowledge Pods: When a file is broken and the search model fails as well, the pod still shows the error of the file. #4885
- Settings and models: On Windows, activated models and the last chosen model are kept also when their files cannot be read or checked for a moment. #4963
- Settings and models: When the model settings could not be loaded, Keiko no longer asks you to set up a model gateway. #4887
- Settings and models: When Keiko answered with an error, Settings no longer says that Keiko did not respond. #4887
- Settings and models: The command for the Editor settings opens the Editor tab also when Settings was closed. #4931
- Updates and installation: On macOS, updating from the app no longer fails because another program left an ended process behind. #4936
- Project checks: On Windows, when Docker is set to Windows containers, project checks use the next way to run instead of failing at once. #4947
- Start and stop: On macOS, stopping or quitting Keiko no longer fails because another program left an ended process behind. #4936
- General: The time your computer sleeps no longer counts toward the 12 hours after which a Keiko window has to be connected again. #4905
- General: The list of browser approvals in Settings stays readable, and approvals can be revoked, also when a window has been open for more than 30 days. #4931
- General: The speed display now also measures models whose text arrives in larger pieces, as in long Coding Workbench tasks. #4936
- General: Screen readers no longer read the value of the speed display twice. #4842
- General: The heading of Workspace Trust no longer breaks inside a word in a narrow window. #4894

### Known limits

- On Linux, Keiko from npm has no Coding Workbench; it runs on Windows (x64) and macOS. #4974
- On Windows, the first Workbench task after Keiko starts takes about 5 seconds longer to begin than in 1.9.1: on average about 23 instead of 19 seconds, measured with five Workbenches starting at once, on the same five Windows 11 test computers with both versions (19 runs). The cause is not proven yet. #4931
- In the Git window, pushing a branch and creating or changing a pull request work only while exactly one Coding Workbench task is running, and only in the folder of that task. After the task has ended, push with your usual Git program. #4931
- On Windows without a container runtime, `keiko verify` checks a private copy of the project: files a build writes are not kept. #4842
- When you change the model for new Chats in another browser window, Settings shows it only after you open or reload Settings again. #4842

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
