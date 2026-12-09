// #4616: a refused clone or open names what to change in plain language, records the same closed
// refusal in the body-free diagnostic, and a folder chosen in the system chooser opens at once.

import { StrictMode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { ApiError } from "@/lib/api";
import type { ProjectWithAvailability } from "@/lib/types";
import { AddRepositoryDialog } from "./AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

const PROJECT: ProjectWithAvailability = {
  path: "/repos/alpha",
  name: "alpha",
  favorite: false,
  createdAt: 0,
  lastOpenedAt: 0,
  available: true,
  workspaceAvailable: true,
};

function client(overrides: Partial<GitClientSeam>): GitClientSeam {
  return { ...DEFAULT_GIT_CLIENT, ...overrides };
}

function captureOperations(): (ClientDiagnosticMeta | undefined)[] {
  const metas: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => {
    if (meta?.gitClientOperation !== undefined) metas.push(meta);
  });
  return metas;
}

afterEach(() => {
  resetClientDiagnosticWriter();
});

async function clone(cloneRepository: GitClientSeam["cloneRepository"]): Promise<void> {
  const user = userEvent.setup();
  render(
    <AddRepositoryDialog
      client={client({ cloneRepository })}
      onAdded={vi.fn()}
      onClose={vi.fn()}
      initialMode="clone"
    />,
  );
  await user.type(screen.getByLabelText("Repository URL"), "https://secret-host.test/o/r.git");
  await user.type(screen.getByLabelText("Clone to folder"), "/work/private-target{Enter}");
}

describe("AddRepositoryDialog after the system chooser answered (#4616)", () => {
  it("names a folder Keiko may not use and records the closed refusal once", async () => {
    const operations = captureOperations();
    render(
      <StrictMode>
        <AddRepositoryDialog
          client={client({})}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="open"
          initialPickerOutcome={{ kind: "error", message: "server sentence", denied: true }}
        />
      </StrictMode>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Keiko may not use this folder.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("server sentence");
    await waitFor(() => expect(operations).toHaveLength(2));
    expect(operations.map((meta) => meta?.gitClientOperation)).toEqual([
      { operation: "repository-register", outcome: "started" },
      { operation: "repository-register", outcome: "failed", refusal: "folder-denied" },
    ]);
    expect(operations[1]?.errorKind).toBe("permission-denied");
    expect(operations[1]?.correlationId).toBe(operations[0]?.correlationId);
  });

  it("shows a localized sentence, not the chooser's English text, for a failure that is not a refusal, and records nothing", () => {
    const operations = captureOperations();
    render(
      <AddRepositoryDialog
        client={client({})}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="open"
        initialPickerOutcome={{ kind: "error", message: "The chooser failed." }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The folder chooser could not be opened. Enter the folder path instead.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("The chooser failed.");
    expect(operations).toHaveLength(0);
  });
});

describe("AddRepositoryDialog refusals (#4616)", () => {
  it.each([
    ["REPOSITORY_URL_INVALID", 400, "repository-url-invalid", /HTTPS or SSH address/u],
    ["DESTINATION_EXISTS", 409, "destination-exists", /already exists there/u],
    [
      "DESTINATION_HOLDS_CLONE",
      409,
      "destination-holds-clone",
      /already holds this repository.*Open local repository/u,
    ],
    ["DESTINATION_DENIED", 403, "destination-denied", /may not create a folder there/u],
    ["GIT_CLONE_NOT_FOUND", 409, "repository-access-refused", /not found, or you have no access/u],
  ] as const)("shows %s as its own plain sentence", async (code, status, refusal, text) => {
    const operations = captureOperations();
    await clone(vi.fn(() => Promise.reject(new ApiError(code, "server sentence", status))));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("server sentence");
    expect(alert).not.toHaveTextContent(code);
    expect(operations.at(-1)?.gitClientOperation).toEqual({
      operation: "repository-clone",
      outcome: "failed",
      refusal,
    });
    const recorded = JSON.stringify(operations);
    expect(recorded).not.toContain("secret-host");
    expect(recorded).not.toContain("private-target");
  });

  it("shows a localized generic sentence, never the server's text or code, for a failure it cannot name", async () => {
    const operations = captureOperations();
    await clone(vi.fn(() => Promise.reject(new ApiError("INTERNAL", "boom", 500))));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Keiko could not add this repository. Try again.");
    expect(alert).not.toHaveTextContent("boom");
    expect(alert).not.toHaveTextContent("INTERNAL");
    expect(operations.at(-1)?.gitClientOperation).toEqual({
      operation: "repository-clone",
      outcome: "failed",
      refusal: "other",
    });
  });

  it.each([
    ["DENIED", 403, /may not use this folder/u],
    ["PATH_NOT_FOUND", 400, /folder does not exist/u],
    ["PATH_NOT_DIRECTORY", 400, /a file, not a folder/u],
  ] as const)(
    "shows the refused folder %s as its own plain sentence",
    async (code, status, text) => {
      const user = userEvent.setup();
      const registerRepository = vi.fn(() =>
        Promise.reject(new ApiError(code, "server sentence", status)),
      );
      render(
        <AddRepositoryDialog
          client={client({ registerRepository })}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="open"
        />,
      );
      await user.type(screen.getByLabelText("Local repository path"), "/repos/refused{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent(text);
    },
  );
});

describe("AddRepositoryDialog opens a chosen folder at once (#4616)", () => {
  it("registers the chosen folder exactly once, also under StrictMode, and closes", async () => {
    const registerRepository = vi.fn(() => Promise.resolve({ project: PROJECT }));
    const onAdded = vi.fn();
    const onClose = vi.fn();
    render(
      <StrictMode>
        <AddRepositoryDialog
          client={client({ registerRepository })}
          onAdded={onAdded}
          onClose={onClose}
          initialMode="open"
          initialLocalPath="/repos/alpha"
          submitOnOpen
        />
      </StrictMode>,
    );
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(PROJECT));
    expect(registerRepository).toHaveBeenCalledTimes(1);
    expect(registerRepository).toHaveBeenCalledWith({ path: "/repos/alpha" }, expect.any(String));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open with the chosen path and the refusal when the folder is refused", async () => {
    const registerRepository = vi.fn(() =>
      Promise.reject(new ApiError("DENIED", "server sentence", 403)),
    );
    const onClose = vi.fn();
    render(
      <AddRepositoryDialog
        client={client({ registerRepository })}
        onAdded={vi.fn()}
        onClose={onClose}
        initialMode="open"
        initialLocalPath="/repos/refused"
        submitOnOpen
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/may not use this folder/u);
    expect(screen.getByLabelText("Local repository path")).toHaveValue("/repos/refused");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("never submits on open without a chosen path or in clone mode", () => {
    const registerRepository = vi.fn(() => Promise.resolve({ project: PROJECT }));
    const cloneRepository = vi.fn(() => Promise.resolve({ project: PROJECT }));
    render(
      <AddRepositoryDialog
        client={client({ registerRepository, cloneRepository })}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="open"
        submitOnOpen
      />,
    );
    render(
      <AddRepositoryDialog
        client={client({ registerRepository, cloneRepository })}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="clone"
        initialLocalPath="/repos/alpha"
        submitOnOpen
      />,
    );
    expect(registerRepository).not.toHaveBeenCalled();
    expect(cloneRepository).not.toHaveBeenCalled();
  });
});
