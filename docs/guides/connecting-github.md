# Connecting GitHub

You connect GitHub in the **Knowledge Pods** hub (the **Local Knowledge** window): select **Create
GitHub Pod**, choose **Add a new connection** if you already have one, enter the GitHub web address
(**Base URL**) and a personal access token (**API token**), and select **Verify connection**. Then
choose the repositories and select **Create GitHub Pod** again. The token is stored in Keiko's
secret vault and is never shown again.

## Which token to create

Create a **fine-grained personal access token** and limit it to the repositories the Pod needs. A
classic token with the `repo` scope also works, but it reaches every repository you can see, so use
it only where fine-grained tokens are not available.

Under the form's token field, **Which token do I create?** lists the permissions and links to the
page on which you create it. The link is built from the address you entered:

| GitHub                               | Address you enter                | Token creation page                                             |
| ------------------------------------ | -------------------------------- | --------------------------------------------------------------- |
| GitHub.com                           | `https://github.com`             | `https://github.com/settings/personal-access-tokens/new`        |
| Enterprise Cloud with data residency | `https://SUBDOMAIN.ghe.com`      | `https://SUBDOMAIN.ghe.com/settings/personal-access-tokens/new` |
| Enterprise Server 3.20 or newer      | `https://YOUR-SERVER` (your own) | `https://YOUR-SERVER/settings/personal-access-tokens/new`       |

Choose the account or organization that owns the repositories as the **Resource owner**. One token
covers one owner. If the organization requires approval for tokens, the token reads only public data
until an administrator approves it.

## Permissions

GitHub adds **Metadata: Read-only** by itself. Set the others under **Repository permissions**.

| What Keiko does                                                                                      | Permission                          |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Read pull requests, reviews, review threads and comments                                             | Pull requests: Read-only            |
| Read files, commits, branches, comparisons and releases                                              | Contents: Read-only                 |
| Read issues and issue comments                                                                       | Issues: Read-only                   |
| Read commit statuses, workflow runs, jobs and failed job logs (why a check failed)                   | Commit statuses, Actions: Read-only |
| Publish reviews and comments, open and update pull requests, request reviewers, resolve threads      | Pull requests: Read and write       |
| Create, update and comment on issues                                                                 | Issues: Read and write              |
| Create and delete branches, merge pull requests, create and publish releases, generate release notes | Contents: Read and write            |
| Re-run the failed jobs of a workflow run                                                             | Actions: Read and write             |

Check runs and their annotations are not listed among the permissions of a fine-grained token, and
GitHub lists the Checks API as a fine-grained token limitation. When GitHub refuses check results to
a fine-grained token, use a classic token with the `repo` scope; Keiko shows an unproven check
permission as not yet verified until GitHub answers.

To explain a failed check, Keiko reads the end of the failed job's log. GitHub serves logs from its
log storage, a different host; Keiko follows that one redirect without sending your token there and
keeps only the last lines up to the error. If your network blocks that host, the analysis still
shows the check results, annotations and failed steps and says that a log could not be read.

Comments on an issue or pull request conversation need Issues: write or Pull requests: write.

Give only the write permissions you want Keiko to be able to use. Every change on GitHub still asks
for your confirmation according to the autonomy mode you chose.

## When connecting fails

| What Keiko says                                    | What to do                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The token is invalid or has expired                | Create a new token and use **Replace token** in the Pod's menu (**Update connection** only rebinds a Pod to a replaced token).                                                                                                                                                   |
| The token lacks a permission                       | Add the permission named in the message in GitHub's token settings.                                                                                                                                                                                                              |
| Single sign-on is required                         | Classic token: in GitHub open Settings, Developer settings, Personal access tokens, select the token, choose Configure SSO and authorize the organization. Fine-grained token: it is authorized when it is created, so create a new one with the organization as resource owner. |
| The organization only allows approved IP addresses | Ask the organization's GitHub administrator to allow this computer's address.                                                                                                                                                                                                    |
| GitHub reports a problem on its side               | Nothing is wrong with your token. Try again in a few minutes.                                                                                                                                                                                                                    |
| The request limit is used up                       | Wait until the time shown, then try again.                                                                                                                                                                                                                                       |
| GitHub could not be reached                        | Check the network connection and the address.                                                                                                                                                                                                                                    |

More on the connection model and verification: [GitHub connector connections](../qa/github-connector-settings.md).
