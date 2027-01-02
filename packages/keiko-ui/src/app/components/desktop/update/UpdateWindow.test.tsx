import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type {
  UpdatePreflightReport,
  UpdateRemediationStatusReport,
  UpdateSession,
  UpdateSessionStatus,
} from "@/lib/types";
import { ApiError } from "@/lib/api";
import { redeemCodingAppSessionPairingNavigation } from "@/lib/coding-app-session-client";
import { UpdateWindow, type UpdateWindowApi } from "./UpdateWindow";
import styles from "./UpdateWindow.module.css";
import { UpdateStartupNotice } from "./UpdateStartupNotice";

const reportClientDiagnosticMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", () => ({
  reportClientDiagnostic: reportClientDiagnosticMock,
}));

function isCommand(text: string | RegExp): (value: string, element: Element | null) => boolean {
  return (_, element) => {
    if (element?.tagName !== "CODE") return false;
    const command = element.textContent;
    return typeof text === "string" ? command === text : text.test(command);
  };
}

function preflight(overrides: Partial<UpdatePreflightReport> = {}): UpdatePreflightReport {
  return {
    schemaVersion: 1,
    checkedAt: "2026-06-30T12:00:00.000Z",
    currentVersion: "0.2.9",
    targetVersion: "0.2.10",
    updateAvailable: true,
    status: "update-available",
    availabilityState: "update-available",
    severity: "normal",
    registryStatus: "ok",
    releaseMetadataStatus: "live",
    userActionRequired: false,
    affectedStateStores: [],
    blockers: [],
    manualUpdateRequired: false,
    oneClickEligible: true,
    candidate: {
      schemaVersion: "1",
      candidateId: "candidate-0.2.10",
      targetVersion: "0.2.10",
      confirmationDigest: "a".repeat(64),
      executionToken: "b".repeat(64),
      issuedAt: "2026-06-30T12:00:00.000Z",
      expiresAt: "2026-06-30T12:10:00.000Z",
    },
    patchNotes: {
      collapsed: true,
      summary: "Plain-language patch notes.",
      bullets: ["Improves update readiness.", "Keeps technical logs secondary."],
      details: ["Internal packaging detail."],
    },
    warnings: [],
    ...overrides,
  };
}

function session(overrides: Partial<UpdateSession> = {}): UpdateSession {
  return {
    schemaVersion: "1",
    sessionId: "update-session-1",
    candidateId: "candidate-0.2.10",
    candidateDigest: "c".repeat(64),
    correlationId: "update-correlation-1",
    packageName: "@oscharko-dev/keiko",
    targetVersion: "0.2.10",
    restartCommandPreview: {
      executable: "keiko",
      args: [
        "restart",
        "--port",
        "1990",
        "--host",
        "127.0.0.1",
        "--state-dir",
        "/tmp/keiko update state",
      ],
      label: "keiko restart --port 1990 --host 127.0.0.1 --state-dir '/tmp/keiko update state'",
    },
    phase: "running",
    lifecycle: {
      phase: "downloading",
      progress: { completedBytes: 0 },
      cancellationCutoff: "not-reached",
    },
    failureReason: "none",
    startedAt: "2026-06-30T12:00:00.000Z",
    updatedAt: "2026-06-30T12:00:01.000Z",
    cancelable: true,
    retryable: false,
    restartRequired: false,
    message: "Installing update.",
    ...overrides,
  };
}

function sessionStatus(overrides: Partial<UpdateSessionStatus> = {}): UpdateSessionStatus {
  return {
    schemaVersion: "1",
    installMode: {
      schemaVersion: "1",
      status: "supported",
      packageName: "@oscharko-dev/keiko",
      packageManager: "npm",
      commandPreview: {
        executable: "npm",
        args: ["install", "-g", "@oscharko-dev/keiko@0.2.10"],
        label: "npm install -g @oscharko-dev/keiko@0.2.10",
      },
    },
    policy: { enabled: true, source: "default" },
    ...overrides,
  };
}

function portableManagedStatus(overrides: Partial<UpdateSessionStatus> = {}): UpdateSessionStatus {
  return sessionStatus({
    installMode: {
      schemaVersion: "1",
      status: "supported",
      packageName: "@oscharko-dev/keiko",
      installKind: "portable-managed",
      installRoot: "/Users/private/Keiko",
      recommendedAction: "portable-managed-update",
      portable: {
        status: "managed",
        target: "macos-arm64",
        updateEligible: true,
        packageVersion: "0.2.9",
        stable: true,
        managedRootKind: "home-relative",
      },
      asset: {
        target: "macos-arm64",
        fileName: "keiko-macos-arm64.zip",
        packageVersion: "0.2.10",
        verificationStatus: "verified",
      },
    },
    ...overrides,
  });
}

function portableReleaseReport(
  overrides: Partial<UpdatePreflightReport> = {},
): UpdatePreflightReport {
  return preflight({
    installabilitySource: "github-release-asset",
    portableAsset: {
      source: "github-release-asset",
      target: "macos-arm64",
      requiredAssetName: "keiko-macos-arm64.zip",
      status: "eligible",
      asset: {
        target: "macos-arm64",
        assetName: "keiko-macos-arm64.zip",
        assetId: 120,
        releaseId: 12,
        sizeBytes: 48_000_000,
        uncompressedSizeBytes: 96_000_000,
        sha256: "0".repeat(64),
        manifestAssetName: "macos-arm64-portable-manifest.json",
        manifestAssetId: 121,
        manifestSizeBytes: 4_096,
        manifestSha256: "1".repeat(64),
        checksumAssetName: "macos-arm64-SHA256SUMS.txt",
        checksumAssetId: 122,
        checksumSizeBytes: 512,
        checksumSha256: "2".repeat(64),
        checksumVerified: true,
      },
    },
    release: {
      source: "github-release",
      tag: "v0.2.10",
      title: "Keiko 0.2.10",
      summary: "Portable update.",
      notes: ["Portable update."],
      url: "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.10",
    },
    ...overrides,
  });
}

function remediation(
  overrides: Partial<UpdateRemediationStatusReport> = {},
): UpdateRemediationStatusReport {
  return {
    schemaVersion: 1,
    checkedAt: "2026-06-30T12:00:00.000Z",
    targetVersion: "0.2.10",
    overallStatus: "not-required",
    updateCanComplete: true,
    actions: [],
    affectedFeatures: [],
    warnings: [],
    ...overrides,
  };
}

function apiFor(
  args: {
    readonly report?: UpdatePreflightReport;
    readonly status?: UpdateSessionStatus;
    readonly remediation?: UpdateRemediationStatusReport;
  } = {},
): UpdateWindowApi {
  const report = args.report ?? preflight();
  const status = args.status ?? sessionStatus();
  const rem = args.remediation ?? remediation();
  return {
    fetchPreflight: vi.fn(async () => report),
    checkPreflight: vi.fn(async () => report),
    fetchSessionStatus: vi.fn(async () => status),
    startSession: vi.fn(async () => session({ phase: "preparing", message: "Preparing update." })),
    cancelSession: vi.fn(async () => session({ phase: "cancelled", message: "Update cancelled." })),
    restart: vi.fn(async () => session({ phase: "restart-required" })),
    verifyRestart: vi.fn(async () => session({ phase: "succeeded", message: "Update verified." })),
    fetchRemediationStatus: vi.fn(async () => rem),
    prepareRemediationStatus: vi.fn(async () => rem),
    runRemediationAction: vi.fn(async () => rem),
  };
}

function redeemUpdateWindowPairing(applySession: () => void): Promise<boolean> {
  return redeemCodingAppSessionPairingNavigation({
    readFragment: (): string =>
      encodeCodingAppSessionPairingFragment({
        requestId: "req_update-repair",
        issuedAtMs: 1,
        claim: "e".repeat(64),
      }),
    stripFragment: (): void => undefined,
    postPairing: (): Promise<unknown> => {
      applySession();
      return Promise.resolve({ schemaVersion: "1" });
    },
  });
}

function setClipboard(writeText: (text: string) => Promise<void>): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return descriptor;
}

function restoreClipboard(descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(navigator, "clipboard");
    return;
  }
  Object.defineProperty(navigator, "clipboard", descriptor);
}

describe("UpdateWindow", () => {
  it("shows npm throttling after an earlier session ended", async () => {
    const report = preflight({
      updateAvailable: false,
      status: "degraded",
      registryStatus: "unavailable",
      registryHost: "registry.npmjs.org",
      packageSourceCause: "rate-limited",
      packageSourceHttpStatus: 429,
      oneClickEligible: false,
    });
    const api = apiFor({
      report,
      status: sessionStatus({ lastSession: session({ phase: "failed" }) }),
    });
    render(<UpdateWindow api={api} />);
    expect(await screen.findByText(/npm.*limiting requests/iu)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reports a failed npm target check without manual install advice", async () => {
    const { candidate, ...report } = preflight({
      registryStatus: "ok",
      releaseMetadataStatus: "unavailable",
      packageSourceCause: "unreachable",
      releaseSource: "github",
      oneClickEligible: false,
      manualUpdateRequired: true,
    });
    expect(candidate).toBeDefined();
    const api = apiFor({ report });
    render(<UpdateWindow api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("Checked just now. Update status could not be verified."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Manual install is still pending/iu)).toBeNull();
  });

  it("explains a late portable release outage in the session outcome", async () => {
    const failed = session({
      phase: "failed",
      failureReason: "portable-download-failed",
      releaseFailure: {
        releaseSource: "mirror",
        packageSourceCause: "rate-limited",
        packageSourceHttpStatus: 429,
      },
      message: "generic staging failure",
    });
    render(<UpdateWindow api={apiFor({ status: sessionStatus({ lastSession: failed }) })} />);
    expect(
      (await screen.findAllByText(/release mirror.*limiting requests/iu)).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("generic staging failure")).toBeNull();
  });

  it("names the release mirror and the retry step for a rate limit", async () => {
    const report = preflight({
      packageSourceCause: "rate-limited",
      releaseSource: "mirror",
      packageSourceHttpStatus: 429,
      oneClickEligible: false,
    });
    render(<UpdateWindow api={apiFor({ report })} />);
    expect(await screen.findByText(/release mirror.*limiting requests/iu)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Install update" })).toBeNull();
  });

  it("blames the package source, not the installation, when it is gone at install time", async () => {
    const api = apiFor();
    vi.mocked(api.checkPreflight).mockResolvedValue(
      preflight({ packageSourceCause: "unreachable", oneClickEligible: false }),
    );
    vi.mocked(api.startSession).mockRejectedValue(
      new ApiError("UPDATE_SOURCE_UNAVAILABLE", "The package source did not answer.", 503),
    );
    render(<UpdateWindow api={api} />);

    fireEvent.click(await screen.findByRole("button", { name: "Install update" }));

    expect(await screen.findByText("The package source cannot be reached")).toBeInTheDocument();
    expect(screen.queryByText("Update status unavailable")).toBeNull();
  });

  it("starts initial remediation preparation before session status resolves", async () => {
    let resolveSession!: (status: UpdateSessionStatus) => void;
    const impactReport = preflight({
      impact: {
        entries: [],
        releaseNoteBullets: ["Memory state requires repair."],
        affectedStateStores: ["memory-vault"],
        stateImpact: [],
        userActionRequired: true,
        remediations: ["repair-required"],
      },
    });
    const status = sessionStatus();
    const api = apiFor({ report: impactReport, status });
    vi.mocked(api.fetchSessionStatus).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSession = resolve;
        }),
    );

    render(<UpdateWindow api={api} />);

    await waitFor(() => {
      expect(api.prepareRemediationStatus).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("heading", { name: "Update available" })).toBeNull();

    resolveSession(status);
    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
  });

  it("renders a normal available update with collapsed patch notes and details", async () => {
    const api = apiFor();
    const { container } = render(<UpdateWindow api={api} />);

    const heading = await screen.findByRole("heading", { name: "Update available" });
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
    expect(heading).toHaveAccessibleDescription(/To go back.*backup.*keys/u);
    expect(screen.getByText(/To go back.*backup.*keys/u)).toBeVisible();
    expect(screen.getByText("Current 0.2.9 -> target 0.2.10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Install update" })).toBeEnabled();
    expect(screen.getByText("Patch notes").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("Technical details and logs").closest("details")).not.toHaveAttribute(
      "open",
    );
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(screen.getByRole("button", { name: "Install update" }));
    await waitFor(() => {
      expect(api.startSession).toHaveBeenCalledWith({
        candidateId: "candidate-0.2.10",
        confirmationDigest: "a".repeat(64),
        executionToken: "b".repeat(64),
      });
    });
  });

  it("uses one explicit Update action for eligible portable-managed updates", async () => {
    const api = apiFor({
      report: portableReleaseReport(),
      status: portableManagedStatus(),
    });

    const { container } = render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Click Update. Keiko will download, verify, apply, relaunch, and verify the new version.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/To go back.*backup.*keys/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update Keiko" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Install update" })).toBeNull();
    expect(screen.queryByText("Manual update path")).toBeNull();
    expect(screen.queryByText("npm")).toBeNull();
    expect(screen.queryByText("Yarn")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(screen.getByRole("button", { name: "Update Keiko" }));
    await waitFor(() => {
      expect(api.startSession).toHaveBeenCalledWith({
        candidateId: "candidate-0.2.10",
        confirmationDigest: "a".repeat(64),
        executionToken: "b".repeat(64),
      });
    });
  });

  it("blocks portable checksum mismatches with safety copy and no manual download path", async () => {
    const api = apiFor({
      report: portableReleaseReport({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "malformed",
        },
        blockers: [
          {
            code: "portable-checksum-mismatch",
            severity: "high",
            message: "The release verification file does not match the downloaded update archive.",
            userActionRequired: true,
          },
        ],
      }),
      status: portableManagedStatus(),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(screen.getByText("Update blocked for safety")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keiko could not prove that this update file is the official release file. Your current Keiko version was not changed.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Keep using Keiko normally.")).toBeInTheDocument();
    expect(screen.getByText("Try again later after the release is fixed.")).toBeInTheDocument();
    expect(screen.getByText("Do not install this downloaded update manually.")).toBeInTheDocument();
    expect(screen.queryByText("Manual update instructions")).toBeNull();
    expect(screen.queryByLabelText("Package-manager commands")).toBeNull();
    expect(screen.queryByText("npm")).toBeNull();
    expect(screen.queryByText("Yarn")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open manual download" })).toBeNull();

    fireEvent.click(screen.getByText("Technical details and logs"));
    expect(
      screen.getByText(
        "The release verification file does not match the downloaded update archive.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Check again" })[0] as HTMLElement);
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps generic portable manual download guidance for non-integrity blockers", async () => {
    const api = apiFor({
      report: portableReleaseReport({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "missing",
        },
        blockers: [
          {
            code: "portable-asset-missing",
            severity: "high",
            message: "The matching portable release asset is missing.",
            userActionRequired: true,
          },
        ],
      }),
      status: portableManagedStatus(),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByText("Portable update needs attention")).toBeInTheDocument();
    expect(
      screen.getByText("Keep using the current Keiko version; this update has not replaced it."),
    ).toBeInTheDocument();
    const download = screen.getByRole("link", { name: "Open manual download" });
    expect(download).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.10",
    );
  });

  it("keeps the manual update action when no executable candidate claim exists", async () => {
    const manualReport = portableReleaseReport({
      manualUpdateRequired: true,
      oneClickEligible: false,
      userActionRequired: true,
    });
    Reflect.deleteProperty(manualReport, "candidate");
    const api = apiFor({
      report: manualReport,
      status: portableManagedStatus(),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByText("Portable update needs attention")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open manual download" })).toBeInTheDocument();
    expect(screen.queryByText(/needs a new server-approved update claim/i)).toBeNull();
  });

  it("uses policy-disabled copy for portable-managed updates blocked by local policy", async () => {
    const api = apiFor({
      report: portableReleaseReport(),
      status: portableManagedStatus({
        policy: {
          enabled: false,
          source: "environment",
          reason: "KEIKO_UPDATE_MUTATION_DISABLED disables in-app package mutation.",
        },
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Automatic updates are disabled by local policy. Keep using this version or ask your administrator to enable updates.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Automatic updates disabled by policy")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keiko cannot apply this update because local policy disables in-app update changes. The current version remains usable.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Check again after the policy changes.")).toBeInTheDocument();
    expect(screen.queryByText("Portable update needs attention")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open manual download" })).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Check again" })[0] as HTMLElement);
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Checked just now. Automatic updates are still disabled by local policy.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Manual install is still pending. Follow the approved manual instructions, restart Keiko, then check again.",
      ),
    ).toBeNull();
  });

  // #4358: a Windows installation folder that is not on a local disk, or that Windows could not
  // check just now, used to read "portable setup required". Each has its own words and a way on.
  it.each([
    [
      "portable-install-volume-not-local",
      "portable-volume-not-local",
      "Not on a local disk",
      "Keiko is not installed on a local disk",
      "Install Keiko on a local drive of this computer, then check again.",
    ],
    [
      "portable-install-volume-unverified",
      "portable-volume-unverified",
      "Installation folder not checked",
      "Keiko could not check its installation folder",
      "Try again in a moment. If it keeps happening, restart Keiko.",
    ],
  ] as const)(
    "says why the installation folder stops updates (%s)",
    async (code, reason, status, title, action) => {
      const api = apiFor({
        report: preflight({
          updateAvailable: false,
          status: "degraded",
          availabilityState: "degraded",
          manualUpdateRequired: true,
          oneClickEligible: false,
          portableAsset: {
            source: "github-release-asset",
            target: "windows-x64",
            requiredAssetName: "keiko-windows-x64.zip",
            status: "install-mode-ineligible",
          },
          blockers: [
            { code, severity: "normal", message: "server text", userActionRequired: true },
          ],
        }),
        status: sessionStatus({
          installMode: {
            schemaVersion: "1",
            status: "unsupported",
            packageName: "@oscharko-dev/keiko",
            installKind: "portable-managed",
            reason,
            recommendedAction: "manual-download",
            manualInstructions: "server text",
            portable: {
              status: "managed",
              target: "windows-x64",
              updateEligible: false,
              packageVersion: "0.2.9",
              stable: true,
              managedRootKind: "home-relative",
            },
          },
        }),
      });

      render(<UpdateWindow api={api} />);

      expect(await screen.findByRole("heading", { name: status })).toBeInTheDocument();
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByText(action)).toBeInTheDocument();
      expect(screen.queryByText("Portable setup required")).not.toBeInTheDocument();
    },
  );

  it.each([
    { releaseUrl: undefined, expectedUrl: "https://github.com/oscharko-dev/Keiko/releases" },
    {
      releaseUrl: "https://github.com/oscharko-dev/Keiko/releases/tag/v1.5.1",
      expectedUrl: "https://github.com/oscharko-dev/Keiko/releases/tag/v1.5.1",
    },
  ])(
    "keeps an installed Windows schema-1 package usable without proposing repeated setup (#4400): $expectedUrl",
    async ({ releaseUrl, expectedUrl }) => {
      const unavailableReport = preflight({
        updateAvailable: releaseUrl !== undefined,
        status: "degraded",
        availabilityState: "degraded",
        manualUpdateRequired: true,
        oneClickEligible: false,
        ...(releaseUrl === undefined
          ? {}
          : {
              release: {
                source: "github-release",
                tag: "v1.5.1",
                title: "Test release",
                summary: "",
                notes: [],
                url: releaseUrl,
              },
            }),
        portableAsset: {
          source: "github-release-asset",
          target: "windows-x64",
          requiredAssetName: "keiko-windows-x64.zip",
          status: "install-mode-ineligible",
        },
        blockers: [
          {
            code: "portable-update-unavailable",
            severity: "normal",
            message: "In-app updates unavailable.",
            userActionRequired: true,
          },
        ],
      });
      if (releaseUrl === undefined) {
        Reflect.deleteProperty(unavailableReport, "targetVersion");
        Reflect.deleteProperty(unavailableReport, "release");
      }
      Reflect.deleteProperty(unavailableReport, "candidate");
      const api = apiFor({
        report: unavailableReport,
        status: sessionStatus({
          installMode: {
            schemaVersion: "1",
            status: "unsupported",
            packageName: "@oscharko-dev/keiko",
            installKind: "portable-managed",
            reason: "portable-update-unavailable",
            recommendedAction: "manual-download",
            portable: { status: "managed", target: "windows-x64", updateEligible: false },
          },
        }),
      });
      render(<UpdateWindow api={api} />);
      expect(
        await screen.findByRole("heading", { name: "In-app updates unavailable" }),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "This Windows package cannot update itself. You can keep using Keiko; repeating setup will not enable in-app updates.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Portable setup required")).toBeNull();
      expect(screen.queryByText(/not managed by the launcher yet/u)).toBeNull();
      const releaseLink = screen.getByRole("link", { name: "View official releases" });
      expect(releaseLink).toHaveAttribute("href", expectedUrl);
      expect(releaseLink).toHaveClass("upd-link");
      expect(screen.queryByRole("button", { name: /^Update$/u })).toBeNull();
      if (releaseUrl === undefined) {
        fireEvent.click(screen.getByRole("button", { name: "Check again" }));
        await waitFor(() => expect(api.checkPreflight).toHaveBeenCalledTimes(1));
      }
      expect(screen.queryByText("Portable setup required")).toBeNull();
      expect(api.startSession).not.toHaveBeenCalled();
    },
  );

  it("tells the owner of a retired Linux archive to move to npm", async () => {
    const report = preflight({
      updateAvailable: false,
      status: "degraded",
      availabilityState: "degraded",
      manualUpdateRequired: true,
      oneClickEligible: false,
      portableAsset: {
        source: "github-release-asset",
        target: "linux-x64",
        requiredAssetName: "keiko-linux-x64.tar.gz",
        status: "install-mode-ineligible",
      },
      blockers: [
        {
          code: "portable-update-unavailable",
          severity: "normal",
          message: "In-app updates unavailable.",
          userActionRequired: true,
        },
      ],
    });
    Reflect.deleteProperty(report, "candidate");
    render(<UpdateWindow api={apiFor({ report })} />);

    expect(
      await screen.findByText(
        "Keiko is no longer published as a Linux archive, so this installation receives no more updates.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("npm install -g @oscharko-dev/keiko")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy npm command" })).toBeInTheDocument();
    expect(screen.queryByText(/Windows/u)).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Check again" })[0] as HTMLElement);
    expect(
      await screen.findByText(
        "Checked just now. Linux archives are no longer published; install Keiko from npm to receive updates.",
      ),
    ).toBeInTheDocument();
  });

  it("uses setup-required copy for unmanaged portable bootstrap installs", async () => {
    const api = apiFor({
      report: preflight({
        updateAvailable: false,
        status: "degraded",
        availabilityState: "degraded",
        manualUpdateRequired: true,
        oneClickEligible: false,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "install-mode-ineligible",
        },
        blockers: [
          {
            code: "portable-install-mode-ineligible",
            severity: "normal",
            message:
              "Run the portable setup flow from the Keiko launcher before using in-app updates.",
            userActionRequired: true,
          },
        ],
      }),
      status: sessionStatus({
        installMode: {
          schemaVersion: "1",
          status: "unsupported",
          packageName: "@oscharko-dev/keiko",
          installKind: "portable-bootstrap",
          reason: "portable-bootstrap",
          recommendedAction: "portable-bootstrap-setup",
          manualInstructions:
            "Run the portable setup flow from the Keiko launcher before using in-app updates.",
          portable: {
            status: "bootstrap",
            target: "macos-arm64",
            updateEligible: false,
            packageVersion: "0.2.9",
            stable: true,
            managedRootKind: "home-relative",
          },
        },
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByRole("heading", { name: "Portable setup required" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Current 0.2.9; portable setup is required for in-app updates."),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(
        "Run the portable setup flow from the Keiko launcher before using in-app updates.",
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("Portable setup required").length).toBeGreaterThan(1);
    expect(
      screen.getByText(
        "This Keiko folder is not managed by the launcher yet, so Keiko cannot update itself from inside the app.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Update status unavailable")).toBeNull();
    expect(screen.queryByText("Current 0.2.9 -> target unknown")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Check again" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Checked just now. Portable setup is still required before in-app updates can run.",
      ),
    ).toBeInTheDocument();
  });

  it("uses organization-managed copy for externally managed portable installs", async () => {
    const api = apiFor({
      report: preflight({
        updateAvailable: false,
        status: "degraded",
        availabilityState: "degraded",
        manualUpdateRequired: true,
        oneClickEligible: false,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "install-mode-ineligible",
        },
        blockers: [
          {
            code: "portable-install-managed-externally",
            severity: "normal",
            message:
              "This Keiko install is managed outside the app and is not eligible for self-update.",
            userActionRequired: true,
          },
        ],
      }),
      status: sessionStatus({
        installMode: {
          schemaVersion: "1",
          status: "unsupported",
          packageName: "@oscharko-dev/keiko",
          installKind: "portable-it-managed",
          reason: "portable-it-managed",
          recommendedAction: "manual-download",
          manualInstructions:
            "This Keiko install is managed outside the app and is not eligible for self-update.",
          portable: {
            status: "it-managed",
            target: "macos-arm64",
            updateEligible: false,
            packageVersion: "0.2.9",
            stable: true,
            managedRootKind: "absolute-local",
          },
        },
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByRole("heading", {
        name: "Updates managed by your organization",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Current 0.2.9; updates are managed outside this app."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keep using this version. Updates for this install must come from your approved rollout path.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "This Keiko install is managed outside the app, so Keiko will not replace it from here.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Install a newer version only through your approved software rollout or administrator.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("portable-it-managed")).toBeInTheDocument();
    expect(screen.queryByText("Portable setup required")).toBeNull();
    expect(screen.queryByText("Run the portable setup flow from the Keiko launcher")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Check again" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Checked just now. This install is still managed outside Keiko, so in-app updates are not available.",
      ),
    ).toBeInTheDocument();
  });

  it("uses release-unavailable copy for portable metadata network failures", async () => {
    const api = apiFor({
      report: preflight({
        updateAvailable: false,
        status: "degraded",
        availabilityState: "degraded",
        registryStatus: "not-used",
        releaseMetadataStatus: "unavailable",
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "unavailable",
        },
        blockers: [
          {
            code: "portable-release-unavailable",
            severity: "normal",
            message: "Release asset metadata is unavailable for portable updates.",
            userActionRequired: true,
          },
        ],
      }),
      status: portableManagedStatus(),
    });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByRole("heading", { name: "Update check unavailable" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Current 0.2.9; update download information could not be verified."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keiko cannot verify the update download information right now. Keep using this version and check again later.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("portable-managed")).toBeInTheDocument();
    expect(screen.getByText("unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Update available")).toBeNull();
    expect(screen.queryByText(/registry is reachable/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "Update Keiko" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Checked just now. Keiko still cannot verify update download information.",
      ),
    ).toBeInTheDocument();
  });

  it("blocks unverified portable signing evidence with safety copy and no manual download path", async () => {
    const api = apiFor({
      report: portableReleaseReport({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
        portableAsset: {
          source: "github-release-asset",
          target: "macos-arm64",
          requiredAssetName: "keiko-macos-arm64.zip",
          status: "malformed",
        },
        blockers: [
          {
            code: "portable-signing-unverified",
            severity: "high",
            message:
              "The portable update has neither valid Keiko release trust nor optional native signing evidence.",
            userActionRequired: true,
          },
        ],
      }),
      status: portableManagedStatus(),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByText("Update blocked for safety")).toBeInTheDocument();
    expect(screen.getByText("Do not install this downloaded update manually.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open manual download" })).toBeNull();
    fireEvent.click(screen.getByText("Technical details and logs"));
    expect(
      screen.getByText(
        "The portable update has neither valid Keiko release trust nor optional native signing evidence.",
      ),
    ).toBeInTheDocument();
  });

  it("blocks automatic install while preserving manual-review remediation copy", async () => {
    const api = apiFor({
      report: preflight({
        userActionRequired: true,
        impact: {
          entries: [],
          releaseNoteBullets: ["Local Knowledge needs review."],
          affectedStateStores: ["local-knowledge"],
          stateImpact: [
            {
              store: "local-knowledge",
              description: "Local Knowledge vectors need reindexing after this update.",
              remediation: "manual-review-required",
              userActionRequired: true,
            },
          ],
          userActionRequired: true,
          remediations: ["manual-review-required"],
        },
      }),
      remediation: remediation({
        overallStatus: "manual-review-required",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge Reindex",
            state: "manual-review-required",
            reason: "Manual review is required before this update can be installed.",
            actionIds: [],
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(screen.getByText("Check the local-state risk before installing.")).toBeInTheDocument();
    expect(
      screen.queryByText("Review the state impact, then install when you are ready."),
    ).toBeNull();
    expect(
      screen.getByText("Manual review is required before this update can be installed."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Install update" })).toBeNull();
    expect(screen.getByText("Local-state risk before install")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This update could affect local state. Continue only if you accept the risk below.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Local Knowledge Reindex")).toBeInTheDocument();
    expect(screen.queryByText("Review required")).toBeNull();
    expect(screen.queryByText("Follow-up action")).toBeNull();
    expect(screen.queryByText("Run or defer this action before finishing.")).toBeNull();
    expect(
      screen.queryByText(
        "Local Knowledge Reindex could stop working or require recovery after this update.",
      ),
    ).toBeNull();
    expect(api.startSession).not.toHaveBeenCalled();
  });

  it("hides manual-review risk after the update is installed", async () => {
    const api = apiFor({
      report: preflight({
        currentVersion: "0.2.10",
        targetVersion: "0.2.10",
        updateAvailable: false,
        status: "current",
        availabilityState: "current",
        severity: "none",
        userActionRequired: false,
      }),
      status: sessionStatus({
        lastSession: session({
          phase: "succeeded",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Update verified. Keiko 0.2.10 is running.",
        }),
      }),
      remediation: remediation({
        overallStatus: "manual-review-required",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge Reindex",
            state: "manual-review-required",
            reason: "Manual review is required before this update can be installed.",
            actionIds: [],
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.queryByText("Local-state risk before install")).toBeNull();
    expect(
      screen.queryByText(
        "This update could affect local state. Continue only if you accept the risk below.",
      ),
    ).toBeNull();
    expect(
      screen.queryByText(
        "Local Knowledge Reindex could stop working or require recovery after this update.",
      ),
    ).toBeNull();
  });

  it("renders the no-update state as no-action messaging", async () => {
    const api = apiFor({
      report: preflight({
        targetVersion: "0.2.9",
        updateAvailable: false,
        status: "current",
        availabilityState: "current",
        severity: "none",
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Keiko is up to date" })).toBeInTheDocument();
    expect(
      screen.getByText("No update is available. You can check again at any time."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/To go back.*backup.*keys/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    const patchNotes = screen.getByText("Patch notes").closest("details");
    expect(patchNotes).not.toHaveAttribute("open");

    fireEvent.click(screen.getByText("Patch notes"));

    expect(screen.getByText("Plain-language patch notes.")).toBeInTheDocument();
    expect(screen.getByText("Improves update readiness.")).toBeInTheDocument();
  });

  it("renders grouped current-release patch notes without repeating the summary", async () => {
    const summary = "Repository intelligence headline.";
    const api = apiFor({
      report: preflight({
        targetVersion: "0.2.9",
        updateAvailable: false,
        status: "current",
        availabilityState: "current",
        severity: "none",
        patchNotes: {
          collapsed: true,
          summary,
          bullets: ["Security hardening.", "Stability fixes."],
          sections: [
            { title: "High · Improvements", bullets: [summary] },
            { title: "Normal · Improvements", bullets: ["Security hardening."] },
            { title: "Normal · Fixes", bullets: ["Stability fixes."] },
          ],
          details: [],
        },
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Keiko is up to date" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Patch notes"));

    const first = screen.getByRole("button", { name: "High · Improvements 1 change" });
    const second = screen.getByRole("button", { name: "Normal · Improvements 1 change" });
    const third = screen.getByRole("button", { name: "Normal · Fixes 1 change" });
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(second).toHaveAttribute("aria-expanded", "false");
    expect(third).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Stability fixes.")).not.toBeVisible();

    fireEvent.click(first);
    fireEvent.click(second);
    fireEvent.click(third);

    expect(screen.getAllByText(summary)).toHaveLength(1);
    expect(screen.getByText("Security hardening.")).toBeVisible();
    expect(screen.getByText("Stability fixes.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open full release notes" })).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.9",
    );

    fireEvent.click(third);

    expect(screen.getByText("Stability fixes.")).not.toBeVisible();
    expect(screen.getByText("Security hardening.")).toBeVisible();
  });

  it("renders a targetless degraded check as unavailable instead of target unknown", async () => {
    const {
      targetVersion: omittedTargetVersion,
      patchNotes: omittedPatchNotes,
      release: omittedRelease,
      ...degradedReport
    } = preflight({
      currentVersion: "0.2.12",
      updateAvailable: false,
      status: "degraded",
      availabilityState: "degraded",
      severity: "low",
      registryStatus: "unavailable",
      releaseMetadataStatus: "not-needed",
      userActionRequired: false,
      blockers: [
        {
          code: "registry-unavailable",
          message: "The update registry could not be reached.",
          severity: "low",
          userActionRequired: false,
        },
      ],
      manualUpdateRequired: false,
      oneClickEligible: false,
      warnings: ["The update registry could not be reached."],
    });
    expect(omittedTargetVersion).toBe("0.2.10");
    expect(omittedPatchNotes).toBeDefined();
    expect(omittedRelease).toBeUndefined();
    const api = apiFor({ report: degradedReport });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByRole("heading", { name: "Update status unavailable" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Current 0.2.12; latest version could not be verified."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Update availability could not be verified. Check again when the registry is reachable.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Current 0.2.12 -> target unknown")).toBeNull();
    expect(screen.queryByText("Keiko is up to date")).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("replaces the generic next step with the source notice when the login was rejected", async () => {
    const api = apiFor({
      report: preflight({
        updateAvailable: false,
        status: "degraded",
        availabilityState: "degraded",
        registryStatus: "unavailable",
        packageSourceCause: "login-rejected",
        oneClickEligible: false,
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByText("Sign-in to the package source expired or wrong"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  });

  it("surfaces load errors and recovers through a manual check", async () => {
    const api = {
      ...apiFor(),
      fetchPreflight: vi.fn(async () => {
        throw new Error("Gateway unavailable");
      }),
    };

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Gateway unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(api.checkPreflight).toHaveBeenCalledTimes(1);
  });

  it("keeps technical details focused on installer output instead of command previews", async () => {
    const installLog = "updated @oscharko-dev/keiko to 0.2.10";

    render(
      <UpdateWindow
        api={apiFor({
          status: sessionStatus({
            activeSession: session({
              phase: "restart-required",
              restartRequired: true,
              cancelable: false,
              message: "Restart Keiko to complete the update.",
              logs: {
                collapsed: true,
                stdoutPreview: installLog,
                stderrPreview: "",
                stdoutBytes: installLog.length,
                stderrBytes: 0,
                truncated: false,
              },
            }),
          }),
        })}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Restart required" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Technical details and logs"));

    expect(screen.queryByText("Command preview")).toBeNull();
    expect(screen.queryByText("npm install -g @oscharko-dev/keiko@0.2.10")).toBeNull();
    expect(screen.getByText("Installer output")).toBeInTheDocument();
    expect(screen.getByText(installLog).closest(".upd-log-preview")).toBeInTheDocument();
  });

  it("does not report a degraded manual check as no newer update available", async () => {
    const {
      targetVersion: omittedTargetVersion,
      patchNotes: omittedPatchNotes,
      release: omittedRelease,
      ...degradedReport
    } = preflight({
      currentVersion: "0.2.12",
      updateAvailable: false,
      status: "degraded",
      availabilityState: "degraded",
      severity: "low",
      registryStatus: "unavailable",
      releaseMetadataStatus: "not-needed",
      blockers: [
        {
          code: "registry-unavailable",
          message: "The update registry could not be reached.",
          severity: "low",
          userActionRequired: false,
        },
      ],
      oneClickEligible: false,
      warnings: ["The update registry could not be reached."],
    });
    expect(omittedTargetVersion).toBe("0.2.10");
    expect(omittedPatchNotes).toBeDefined();
    expect(omittedRelease).toBeUndefined();
    const api = {
      ...apiFor({
        report: preflight({
          targetVersion: "0.2.12",
          currentVersion: "0.2.12",
          updateAvailable: false,
          status: "current",
          availabilityState: "current",
          severity: "none",
        }),
      }),
      checkPreflight: vi.fn(async () => degradedReport),
    };

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Keiko is up to date" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(
      await screen.findByText("Checked just now. Update status could not be verified."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Checked just now. No newer update is available.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Keiko is up to date" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Update status unavailable" })).toBeInTheDocument();
  });

  it("shows pre-install remediation as a notice instead of a runnable action", async () => {
    const api = apiFor({
      report: preflight({
        severity: "critical",
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
        release: {
          source: "github-release",
          tag: "v0.2.10",
          title: "Keiko 0.2.10",
          summary: "Critical packaging update.",
          notes: ["Critical packaging update."],
          url: "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.10",
        },
        impact: {
          entries: [],
          releaseNoteBullets: ["Critical packaging update."],
          affectedStateStores: ["local-knowledge"],
          stateImpact: [
            {
              store: "local-knowledge",
              description: "Local knowledge must be reindexed after this update.",
              remediation: "local-knowledge-reindex-required",
              userActionRequired: true,
            },
          ],
          userActionRequired: true,
          remediations: ["local-knowledge-reindex-required"],
        },
      }),
      status: sessionStatus({
        installMode: {
          schemaVersion: "1",
          status: "unsupported",
          packageName: "@oscharko-dev/keiko",
          reason: "local-checkout",
          manualInstructions: "Run the approved package update outside Keiko.",
        },
      }),
      remediation: remediation({
        overallStatus: "pending",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "degraded",
            reason: "Vectors need reindexing.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: "pending",
            required: true,
            canRun: true,
            canDefer: true,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 2, retainedEntries: 2 },
            message: "Reindex Local Knowledge",
            instructions: "This keeps search results consistent.",
          },
        ],
      }),
    });
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const clipboardDescriptor = setClipboard(writeText);

    const { container } = render(<UpdateWindow api={api} />);

    expect(
      await screen.findByRole("heading", { name: "Critical update available" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Automatic install is unavailable. Follow the approved manual instructions, restart Keiko, then check again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show instructions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide instructions" })).toBeNull();
    const releaseNotes = screen.getByRole("link", { name: "Open release notes" });
    expect(releaseNotes).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/releases/tag/v0.2.10",
    );
    expect(releaseNotes).toHaveAttribute("target", "_blank");
    expect(releaseNotes).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText(/To go back.*backup.*keys/u)).toBeVisible();
    expect(screen.getByText("Manual update path")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keiko cannot safely update itself from this installation. Follow the approved manual instructions, restart Keiko, then verify the version here.",
      ),
    ).toBeInTheDocument();
    const commands = screen.getByText("Manual update instructions").closest("details");
    if (commands === null) throw new Error("Expected manual commands details");
    expect(commands).toBeInTheDocument();
    expect(commands).not.toHaveAttribute("open");

    fireEvent.click(screen.getByText("Manual update instructions"));
    await waitFor(() => {
      expect(commands).toHaveAttribute("open");
    });
    expect(screen.getByText("Run the approved package update outside Keiko.")).toBeInTheDocument();
    expect(screen.getByLabelText("Package-manager commands")).toBeInTheDocument();
    expect(
      screen
        .getByText("Run the approved package update outside Keiko.")
        .closest(".upd-manual-commands-body"),
    ).toBeInTheDocument();
    const npmTargetCommand = "npm install --global --ignore-scripts @oscharko-dev/keiko@0.2.10";
    const yarnTargetCommand = "yarn global add --ignore-scripts @oscharko-dev/keiko@0.2.10";
    expect(screen.getByText("npm")).toBeInTheDocument();
    expect(screen.getByText("Yarn")).toBeInTheDocument();
    expect(
      screen.queryByText(
        isCommand("npm install --global --ignore-scripts @oscharko-dev/keiko@latest"),
      ),
    ).toBeNull();
    expect(screen.getByText(isCommand(npmTargetCommand))).toBeInTheDocument();
    expect(
      screen.queryByText(isCommand("yarn global add --ignore-scripts @oscharko-dev/keiko@latest")),
    ).toBeNull();
    expect(screen.getByText(isCommand(yarnTargetCommand))).toBeInTheDocument();

    const npmCommand = screen.getByText(isCommand(npmTargetCommand));
    const commandCopyCodeClass = styles.cmpCommandCopyCode;
    if (commandCopyCodeClass === undefined) throw new Error("Expected command wrap class");
    expect(npmCommand).toHaveClass(commandCopyCodeClass);
    expect(npmCommand).not.toHaveAttribute("tabindex");
    expect(npmCommand.textContent).toBe(npmTargetCommand);
    const option = within(npmCommand).getByText("--global");
    const optionClass = styles.cmpCommandOption;
    if (optionClass === undefined) throw new Error("Expected command option class");
    expect(option).toHaveClass(optionClass);
    expect(await axe(container)).toHaveNoViolations();

    const npmCopyButton = screen.getByRole("button", { name: "Copy npm command" });
    fireEvent.click(npmCopyButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(npmTargetCommand);
      expect(npmCopyButton).toHaveAttribute("data-copied", "true");
    });
    expect(npmCopyButton).toHaveAttribute("title", "Copied");

    const yarnCopyButton = screen.getByRole("button", { name: "Copy Yarn command" });
    fireEvent.click(yarnCopyButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(yarnTargetCommand);
      expect(yarnCopyButton).toHaveAttribute("data-copied", "true");
    });
    for (const copiedFeedback of screen.getAllByText("Copied")) {
      expect(copiedFeedback).toHaveClass("sr-only");
      expect(copiedFeedback).toHaveAttribute("role", "status");
    }

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Manual install is still pending. Follow the approved manual instructions, restart Keiko, then check again.",
      ),
    ).toBeInTheDocument();

    expect(screen.queryByText("Workflow and state impact")).toBeNull();
    expect(screen.getByText("Follow-up after install")).toBeInTheDocument();
    expect(
      screen.getByText("This update will require this after the package is installed."),
    ).toBeInTheDocument();
    expect(screen.getByText("Local Knowledge Reindex")).toBeInTheDocument();
    expect(screen.getByText("Vectors need reindexing.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run action" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Defer" })).toBeNull();
    restoreClipboard(clipboardDescriptor);
  });

  it("narrows manual package commands to the detected package manager", async () => {
    const api = apiFor({
      report: preflight({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
      }),
      status: sessionStatus({
        installMode: {
          schemaVersion: "1",
          status: "supported",
          packageName: "@oscharko-dev/keiko",
          packageManager: "npm",
          installRoot: "/usr/local/lib/node_modules/@oscharko-dev/keiko",
          commandPreview: {
            executable: "npm",
            args: [
              "install",
              "--global",
              "--ignore-scripts",
              "@oscharko-dev/keiko@<target-version>",
            ],
            label: "npm install --global --ignore-scripts @oscharko-dev/keiko@<target-version>",
          },
        },
        policy: {
          enabled: false,
          source: "environment",
          reason: "Update mutation is disabled in this environment.",
        },
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Manual update instructions"));

    expect(screen.getByText("npm")).toBeInTheDocument();
    expect(
      screen.getByText(
        isCommand("npm install --global --ignore-scripts @oscharko-dev/keiko@0.2.10"),
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(isCommand("yarn global add --ignore-scripts @oscharko-dev/keiko@latest")),
    ).toBeNull();
    expect(screen.queryByText("Yarn")).toBeNull();
  });

  it("shows immediate command-copy feedback while clipboard completion is pending", async () => {
    const api = apiFor({
      report: preflight({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
      }),
    });
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockReturnValue(new Promise(() => {}));
    const clipboardDescriptor = setClipboard(writeText);

    try {
      render(<UpdateWindow api={api} />);

      expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Manual update instructions"));

      const npmCopyButton = screen.getByRole("button", { name: "Copy npm command" });
      fireEvent.click(npmCopyButton);

      expect(writeText).toHaveBeenCalledWith(
        "npm install --global --ignore-scripts @oscharko-dev/keiko@0.2.10",
      );
      expect(npmCopyButton).toHaveAttribute("data-pressed", "true");
      expect(npmCopyButton).toHaveAttribute("data-copied", "false");
      expect(npmCopyButton).toHaveAttribute("title", "Copy npm command");
      expect(screen.queryAllByText("Copied")).toHaveLength(0);
    } finally {
      restoreClipboard(clipboardDescriptor);
    }
  });

  it("shows a text-selection fallback label when clipboard write is unavailable", async () => {
    const api = apiFor({
      report: preflight({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
      }),
    });
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });

    try {
      render(<UpdateWindow api={api} />);

      expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Manual update instructions"));

      const npmCopyButton = screen.getByRole("button", { name: "Copy npm command" });
      fireEvent.click(npmCopyButton);

      await waitFor(() => {
        expect(npmCopyButton).toHaveAttribute("data-selected", "true");
      });
      expect(npmCopyButton).toHaveAttribute("title", "Text selected");
    } finally {
      restoreClipboard(clipboardDescriptor);
      if (execCommandDescriptor === undefined) {
        Reflect.deleteProperty(document, "execCommand");
      } else {
        Object.defineProperty(document, "execCommand", execCommandDescriptor);
      }
    }
  });

  it("reports a copy failure label when neither clipboard nor a text-selection fallback succeeds", async () => {
    const api = apiFor({
      report: preflight({
        manualUpdateRequired: true,
        oneClickEligible: false,
        userActionRequired: true,
      }),
    });
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue(null);

    try {
      render(<UpdateWindow api={api} />);

      expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Manual update instructions"));

      const npmCopyButton = screen.getByRole("button", { name: "Copy npm command" });
      fireEvent.click(npmCopyButton);

      await waitFor(() => {
        expect(npmCopyButton).toHaveAttribute("data-failed", "true");
      });
      expect(npmCopyButton).toHaveAttribute("title", "Copy failed");
    } finally {
      getSelectionSpy.mockRestore();
      restoreClipboard(clipboardDescriptor);
      if (execCommandDescriptor === undefined) {
        Reflect.deleteProperty(document, "execCommand");
      } else {
        Object.defineProperty(document, "execCommand", execCommandDescriptor);
      }
    }
  });

  it("shows update installed when manual check verifies the target version is running", async () => {
    const manualStatus = sessionStatus({
      installMode: {
        schemaVersion: "1",
        status: "unsupported",
        packageName: "@oscharko-dev/keiko",
        reason: "local-checkout",
        manualInstructions: "Run the approved package update outside Keiko.",
      },
    });
    const currentReport = preflight({
      currentVersion: "0.2.10",
      targetVersion: "0.2.10",
      updateAvailable: false,
      status: "current",
      availabilityState: "current",
      severity: "none",
      manualUpdateRequired: false,
      oneClickEligible: true,
    });
    const api = {
      ...apiFor({ status: manualStatus }),
      checkPreflight: vi.fn(async () => currentReport),
    };

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    expect(screen.getByText("Manual update path")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.getByText("Keiko is now running 0.2.10.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The update is installed. No further action is required unless you want to check for a newer release.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Update installed. Keiko is now running 0.2.10.")).toBeInTheDocument();
    expect(screen.queryByText("Manual update path")).toBeNull();
    expect(screen.queryByText("Keiko is up to date")).toBeNull();
  });

  it("uses the completed session target for post-install remediation when the report is current", async () => {
    const { targetVersion: omittedTargetVersion, ...currentReport } = preflight({
      currentVersion: "0.2.10",
      updateAvailable: false,
      status: "current",
      availabilityState: "current",
      severity: "none",
      userActionRequired: true,
      impact: {
        entries: [],
        releaseNoteBullets: ["Local Knowledge needs a follow-up."],
        affectedStateStores: ["local-knowledge"],
        stateImpact: [
          {
            store: "local-knowledge",
            description: "Local knowledge must be reindexed after this update.",
            remediation: "local-knowledge-reindex-required",
            userActionRequired: true,
          },
        ],
        userActionRequired: true,
        remediations: ["local-knowledge-reindex-required"],
      },
    });
    expect(omittedTargetVersion).toBe("0.2.10");
    const api = apiFor({
      report: currentReport,
      status: sessionStatus({
        lastSession: session({
          phase: "succeeded",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Update complete.",
        }),
      }),
      remediation: remediation({
        overallStatus: "pending",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "degraded",
            reason: "Vectors need reindexing.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: "pending",
            required: true,
            canRun: true,
            canDefer: true,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 2, retainedEntries: 2 },
            message: "Reindex Local Knowledge",
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByText("Follow-up action")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Restart required" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Verify restart" })).toBeNull();
    expect(
      screen.getByText(
        "Run or defer the follow-up action before affected workflows are fully ready.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Restart and verification are needed to finish the update."),
    ).toBeNull();
    expect(screen.queryByText("Follow-up after install")).toBeNull();
    expect(screen.getByText("Local Knowledge Reindex")).toBeInTheDocument();
    expect(screen.getByText("Vectors need reindexing.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    await waitFor(() => {
      expect(api.runRemediationAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: "local-knowledge:reindex",
          decision: "run",
          targetVersion: "0.2.10",
        }),
      );
    });
    await waitFor(() => {
      expect(api.fetchRemediationStatus).toHaveBeenCalledTimes(2);
    });
  });

  it("uses the completed session target in the summary before a fresh update check", async () => {
    const api = apiFor({
      report: preflight({
        currentVersion: "0.2.14",
        targetVersion: "0.2.15",
        updateAvailable: true,
        status: "update-available",
        availabilityState: "update-available",
      }),
      status: portableManagedStatus({
        lastSession: session({
          phase: "succeeded",
          targetVersion: "0.2.15",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Portable update 0.2.15 is active and verified.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.getByText("Current 0.2.15 -> target 0.2.15")).toBeInTheDocument();
    expect(screen.queryByText("Current 0.2.14 -> target 0.2.15")).toBeNull();
  });

  it("hides completed remediation after the follow-up action is done", async () => {
    const api = apiFor({
      report: preflight({
        userActionRequired: true,
        impact: {
          entries: [],
          releaseNoteBullets: ["Local Knowledge was refreshed."],
          affectedStateStores: ["local-knowledge"],
          stateImpact: [
            {
              store: "local-knowledge",
              description: "Local Knowledge vectors must be rebuilt after the package update.",
              remediation: "local-knowledge-reindex-required",
              userActionRequired: true,
            },
          ],
          userActionRequired: true,
          remediations: ["local-knowledge-reindex-required"],
        },
      }),
      status: sessionStatus({
        lastSession: session({
          phase: "succeeded",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Update complete.",
        }),
      }),
      remediation: remediation({
        overallStatus: "completed",
        updateCanComplete: true,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "ready",
            reason: "Refresh Local Knowledge vectors before affected grounded workflows are ready.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: "completed",
            required: true,
            canRun: true,
            canDefer: true,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
            message:
              "Refresh Local Knowledge vectors before affected grounded workflows are ready.",
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.queryByText("Follow-up action")).toBeNull();
    expect(screen.queryByText("All required follow-up work is complete.")).toBeNull();
    expect(screen.queryByText("Local Knowledge Reindex")).toBeNull();
    expect(screen.queryByText("Completed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run action" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Defer" })).toBeNull();
    expect(
      screen.queryByText("Choose how to handle this before completing the update."),
    ).toBeNull();
    expect(screen.queryByText("Impact")).toBeNull();
  });

  it("hides persisted manual-review risk after relaunch when the update is current", async () => {
    const { targetVersion: omittedTargetVersion, ...currentReport } = preflight({
      currentVersion: "0.2.10",
      updateAvailable: false,
      status: "current",
      availabilityState: "current",
      severity: "none",
      userActionRequired: false,
    });
    const api = apiFor({
      report: currentReport,
      remediation: remediation({
        overallStatus: "manual-review-required",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "manual-review-required",
            reason: "Local Knowledge requires manual review before the update can complete.",
            actionIds: [],
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Keiko is up to date" })).toBeInTheDocument();
    expect(screen.queryByText("Local-state risk before install")).toBeNull();
    expect(
      screen.queryByText("Local Knowledge requires manual review before the update can complete."),
    ).toBeNull();
    expect(screen.queryByText("This update could affect local state.")).toBeNull();
  });

  it("shows failed remediation metadata as planned follow-up before install", async () => {
    const api = apiFor({
      report: preflight({
        userActionRequired: true,
        impact: {
          entries: [],
          releaseNoteBullets: ["Local Knowledge needs a follow-up."],
          affectedStateStores: ["local-knowledge"],
          stateImpact: [
            {
              store: "local-knowledge",
              description: "Local Knowledge vectors must be rebuilt after the package update.",
              remediation: "local-knowledge-reindex-required",
              userActionRequired: true,
            },
          ],
          userActionRequired: true,
          remediations: ["local-knowledge-reindex-required"],
        },
      }),
      remediation: remediation({
        overallStatus: "failed",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "degraded",
            reason: "Refresh Local Knowledge vectors before affected workflows are ready.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: "failed",
            required: true,
            canRun: true,
            canDefer: false,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
            message: "Refresh Local Knowledge vectors.",
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    const heading = await screen.findByRole("heading", { name: "Update available" });
    expect(heading.closest(".upd-summary")).toHaveAttribute("data-tone", "info");
    expect(screen.getByText("Follow-up after install")).toBeInTheDocument();
    expect(
      screen.getByText("This update will require this after the package is installed."),
    ).toBeInTheDocument();
    expect(screen.getByText("Local Knowledge Reindex")).toBeInTheDocument();
    expect(
      screen.getByText("Refresh Local Knowledge vectors before affected workflows are ready."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Follow-up failed")).toBeNull();
    expect(screen.queryByText("Failed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run action" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Defer" })).toBeNull();
  });

  function postInstallRemediationApi(failure: string): UpdateWindowApi {
    const blocked = failure !== "remediation-execution-failed";
    const { targetVersion: omittedTargetVersion, ...currentReport } = preflight({
      currentVersion: "0.2.10",
      updateAvailable: false,
      status: "current",
      availabilityState: "current",
      severity: "none",
      userActionRequired: true,
      impact: {
        entries: [],
        releaseNoteBullets: ["Local Knowledge needs a follow-up."],
        affectedStateStores: ["local-knowledge"],
        stateImpact: [
          {
            store: "local-knowledge",
            description: "Local Knowledge vectors must be rebuilt after the package update.",
            remediation: "local-knowledge-reindex-required",
            userActionRequired: true,
          },
        ],
        userActionRequired: true,
        remediations: ["local-knowledge-reindex-required"],
      },
    });
    expect(omittedTargetVersion).toBe("0.2.10");
    return apiFor({
      report: currentReport,
      status: sessionStatus({
        lastSession: session({
          phase: "succeeded",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Update complete.",
        }),
      }),
      remediation: remediation({
        overallStatus: blocked ? "pending" : "failed",
        updateCanComplete: false,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: blocked ? "unavailable" : "degraded",
            reason: "Refresh Local Knowledge vectors before affected workflows are ready.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: blocked ? "pending" : "failed",
            failure,
            required: true,
            canRun: true,
            canDefer: false,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
            message: "Refresh Local Knowledge vectors.",
          },
        ],
      }),
    });
  }

  it.each(["remediation-execution-failed", "search-model-change-open", "connector-sync-required"])(
    "keeps post-install remediation failure scoped to the follow-up panel (%s)",
    async (failure) => {
      const api = postInstallRemediationApi(failure);
      render(<UpdateWindow api={api} />);

      expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
      if (failure === "connector-sync-required") {
        expect(screen.getByText(/sync a new pod/iu)).toBeInTheDocument();
        expect(screen.getByText(/check its answers before removing/iu)).toBeInTheDocument();
      } else if (failure === "search-model-change-open") {
        expect(screen.queryByText("Follow-up failed")).toBeNull();
        expect(
          screen.getByText(
            "Finish, retry or discard the search model change in Knowledge Pods, then run this action again.",
          ),
        ).toBeInTheDocument();
      } else {
        expect(screen.getByText("Follow-up failed")).toBeInTheDocument();
        expect(
          screen.getByText(
            "The follow-up action did not complete. Run it again before continuing.",
          ),
        ).toBeInTheDocument();
        expect(screen.getByText("Failed")).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole("button", { name: "Run action" }));
      await waitFor(() => {
        expect(api.runRemediationAction).toHaveBeenCalledWith(
          expect.objectContaining({
            actionId: "local-knowledge:reindex",
            decision: "run",
            targetVersion: "0.2.10",
          }),
        );
      });
    },
  );

  it("lets deferred remediation be run later without repeating the defer action", async () => {
    const api = apiFor({
      report: preflight({
        userActionRequired: true,
        impact: {
          entries: [],
          releaseNoteBullets: ["Local Knowledge can be refreshed later."],
          affectedStateStores: ["local-knowledge"],
          stateImpact: [
            {
              store: "local-knowledge",
              description: "Local Knowledge vectors must be rebuilt after the package update.",
              remediation: "local-knowledge-reindex-required",
              userActionRequired: true,
            },
          ],
          userActionRequired: true,
          remediations: ["local-knowledge-reindex-required"],
        },
      }),
      status: sessionStatus({
        lastSession: session({
          phase: "succeeded",
          restartRequired: false,
          cancelable: false,
          retryable: false,
          message: "Update complete.",
        }),
      }),
      remediation: remediation({
        overallStatus: "completed",
        updateCanComplete: true,
        affectedFeatures: [
          {
            featureId: "local-knowledge",
            label: "Local Knowledge",
            state: "degraded",
            reason: "Refresh Local Knowledge vectors before affected grounded workflows are ready.",
            actionIds: ["local-knowledge:reindex"],
          },
        ],
        actions: [
          {
            actionId: "local-knowledge:reindex",
            kind: "local-knowledge-reindex",
            store: "local-knowledge",
            remediation: "local-knowledge-reindex-required",
            status: "deferred",
            required: true,
            canRun: true,
            canDefer: true,
            userApprovalRequired: true,
            featureIds: ["local-knowledge"],
            scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
            message:
              "Refresh Local Knowledge vectors before affected grounded workflows are ready.",
          },
        ],
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByText("Deferred follow-up")).toBeInTheDocument();
    expect(
      screen.getByText("Skipped for now. Run it later if you want affected workflows fully ready."),
    ).toBeInTheDocument();
    expect(screen.getByText("Local Knowledge Reindex")).toBeInTheDocument();
    expect(screen.getByText("Deferred")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Defer" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => {
      expect(api.runRemediationAction).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: "local-knowledge:reindex",
          decision: "run",
          targetVersion: "0.2.10",
        }),
      );
    });
  });

  it.each([
    ["preparing", "Preparing update", "Preparing update."],
    ["running", "Installing update", "Installing update."],
    ["restart-required", "Restart required", "Restart Keiko to complete the update."],
    ["failed", "Update failed", "Update command failed."],
    ["succeeded", "Update installed", "Update complete."],
  ] as const)("renders %s session state", async (phase, label, message) => {
    const api = apiFor({
      status: sessionStatus({
        activeSession:
          phase === "preparing" || phase === "running" || phase === "restart-required"
            ? session({
                phase,
                message,
                restartRequired: phase === "restart-required",
                retryable: false,
              })
            : undefined,
        lastSession:
          phase === "failed" || phase === "succeeded"
            ? session({ phase, message, retryable: phase === "failed" })
            : undefined,
      }),
    });

    render(<UpdateWindow api={api} />);

    await waitFor(() => {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    });
    expect(
      screen.getByText(
        phase === "restart-required" ? "Keiko 0.2.10 is ready. Finish with one restart." : message,
      ),
    ).toBeInTheDocument();
  });

  it("clarifies restart verification does not restart Keiko", async () => {
    const api = apiFor({
      status: sessionStatus({
        activeSession: session({
          phase: "restart-required",
          restartRequired: true,
          cancelable: false,
          message: "Restart Keiko to complete the update.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    const button = await screen.findByRole("button", { name: "Verify restart" });
    const help = screen.getByText("When Keiko opens again, click Verify restart.");
    const restartDetails = screen
      .getAllByText("Restart instructions")
      .map((entry) => entry.closest("details"))
      .find((entry): entry is HTMLDetailsElement => entry !== null);
    if (restartDetails === undefined) throw new Error("restart details panel not found");
    expect(
      screen.getByText("Restart and verification are needed to finish the update."),
    ).toBeInTheDocument();
    expect(restartDetails).toHaveAttribute("open");
    expect(screen.getByText("Restart instructions")).toBeInTheDocument();
    expect(screen.queryByText("Open for instructions.")).not.toBeInTheDocument();
    expect(screen.getByText("Keiko 0.2.10 is ready. Finish with one restart.")).toBeInTheDocument();
    expect(
      screen.getByText("Copy the command below, paste it into your terminal, and press Enter."),
    ).toBeInTheDocument();
    expect(screen.getByText("Restart Keiko")).toBeInTheDocument();
    expect(
      screen.getByText(
        isCommand(
          "keiko restart --port 1990 --host 127.0.0.1 --state-dir '/tmp/keiko update state'",
        ),
      ),
    ).toBeInTheDocument();
    expect(restartDetails).not.toContainElement(button);
    expect(screen.queryByText("Foreground terminal")).not.toBeInTheDocument();
    expect(screen.queryByText("keiko ui")).not.toBeInTheDocument();
    expect(button).toHaveAttribute("aria-describedby", help.id);
  });

  it("falls back to generic restart guidance when no targeted restart command is available", async () => {
    const api = apiFor({
      status: sessionStatus({
        activeSession: session({
          phase: "restart-required",
          restartCommandPreview: undefined,
          restartRequired: true,
          cancelable: false,
          message: "Restart Keiko to complete the update.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Restart required" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Restart Keiko from the same launcher you used before, then return here and verify.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Restart Keiko")).not.toBeInTheDocument();
    expect(screen.queryByText(/keiko restart/u)).not.toBeInTheDocument();
  });

  it("keeps restart mismatch in the restart instructions flow", async () => {
    const api = apiFor({
      status: sessionStatus({
        activeSession: session({
          phase: "restart-required",
          failureReason: "restart-version-mismatch",
          restartRequired: true,
          cancelable: false,
          message:
            "Restart not detected yet. Run the restart command, then try Verify restart again.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Restart required" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify restart" })).toBeInTheDocument();
    const restartDetails = screen.getByText("Restart instructions").closest("details");
    const mismatchNotice = screen.getByText(
      "Restart not detected yet. Run the restart command, then try Verify restart again.",
    );
    expect(restartDetails).toBeInTheDocument();
    expect(mismatchNotice.closest(".upd-restart-verification-feedback")).toBeInTheDocument();
    expect(restartDetails).not.toContainElement(mismatchNotice);
    expect(screen.getByText("Keiko 0.2.10 is ready. Finish with one restart.")).toBeInTheDocument();
    expect(
      screen.getByText(
        isCommand(
          "keiko restart --port 1990 --host 127.0.0.1 --state-dir '/tmp/keiko update state'",
        ),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Update failed")).not.toBeInTheDocument();
    expect(screen.queryByText("Install update")).not.toBeInTheDocument();
  });

  it("keeps restart verification mismatches out of the install flow after clicking verify", async () => {
    const pending = session({
      phase: "restart-required",
      restartRequired: true,
      cancelable: false,
      message: "Restart Keiko to complete the update.",
    });
    const mismatch = session({
      phase: "restart-required",
      failureReason: "restart-version-mismatch",
      restartRequired: true,
      cancelable: false,
      message: "Restart not detected yet. Run the restart command, then try Verify restart again.",
    });
    const pendingStatus = sessionStatus({ activeSession: pending });
    const mismatchStatus = sessionStatus({ activeSession: mismatch });
    const api = {
      ...apiFor({ status: pendingStatus }),
      fetchSessionStatus: vi.fn(async () => pendingStatus),
      verifyRestart: vi.fn(async () => mismatch),
    };
    api.fetchSessionStatus.mockResolvedValueOnce(pendingStatus).mockResolvedValue(mismatchStatus);

    render(<UpdateWindow api={api} />);

    const button = await screen.findByRole("button", { name: "Verify restart" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(api.verifyRestart).toHaveBeenCalledWith({ targetVersion: "0.2.10" });
    });
    expect(
      await screen.findByText(
        "Restart not detected yet. Run the restart command, then try Verify restart again.",
      ),
    ).toBeInTheDocument();
    const restartDetails = screen.getByText("Restart instructions").closest("details");
    const mismatchNotice = screen.getByText(
      "Restart not detected yet. Run the restart command, then try Verify restart again.",
    );
    expect(restartDetails).toBeInTheDocument();
    expect(mismatchNotice.closest(".upd-restart-verification-feedback")).toBeInTheDocument();
    expect(restartDetails).not.toContainElement(mismatchNotice);
    expect(screen.getByRole("button", { name: "Verify restart" })).toBeEnabled();
    expect(screen.queryByText("Update failed")).not.toBeInTheDocument();
    expect(screen.queryByText("Install update")).not.toBeInTheDocument();
  });

  it("uses installed-state copy and preserves patch notes after a targetless current check", async () => {
    const installedStatus = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        restartRequired: false,
        cancelable: false,
        retryable: false,
        message: "Update complete.",
      }),
    });
    const {
      targetVersion: omittedTargetVersion,
      patchNotes: omittedPatchNotes,
      release: omittedRelease,
      ...currentReport
    } = preflight({
      currentVersion: "0.2.10",
      updateAvailable: false,
      status: "current",
      availabilityState: "current",
      severity: "none",
    });
    expect(omittedTargetVersion).toBe("0.2.10");
    expect(omittedPatchNotes).toBeDefined();
    expect(omittedRelease).toBeUndefined();
    const api = {
      ...apiFor({ status: installedStatus }),
      checkPreflight: vi.fn(async () => currentReport),
    };

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "The update is installed. No further action is required unless you want to check for a newer release.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Review the state impact, then install when you are ready."),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText("Checked just now. No newer update is available."),
    ).toBeInTheDocument();
    const outcomeDetails = screen.getByText("Patch notes").closest("details");
    const installedLabels = screen.getAllByText("Update installed");
    expect(outcomeDetails).toBeInTheDocument();
    expect(screen.getByText("Patch notes")).toHaveClass("upd-secondary-btn");
    expect(outcomeDetails).toContainElement(screen.getByText("Patch notes"));
    expect(installedLabels).toHaveLength(2);
    expect(outcomeDetails).toContainElement(installedLabels[1] as HTMLElement);
    expect(screen.getByText("Plain-language patch notes.")).toBeInTheDocument();
  });

  it("retries a failed terminal update session", async () => {
    const api = apiFor({
      status: sessionStatus({
        lastSession: session({
          phase: "failed",
          retryable: true,
          message: "Update command failed.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    fireEvent.click(await screen.findByRole("button", { name: "Retry update" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
  });

  it("checks again after a cancelled update session", async () => {
    const api = apiFor({
      status: sessionStatus({
        lastSession: session({
          phase: "cancelled",
          retryable: false,
          message: "Update cancelled.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("heading", { name: "Update available" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
  });

  it("requires a fresh server claim before presenting another install action", async () => {
    const { candidate: _candidate, ...reportWithoutClaim } = preflight();
    const api = apiFor({ report: reportWithoutClaim });

    render(<UpdateWindow api={api} />);

    expect(
      await screen.findByText(/needs a new server-approved update claim/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Install update" })).toBeNull();
  });

  it("does not offer retry for a session bound to a replaced candidate", async () => {
    const replacement = preflight({
      checkedAt: "2026-06-30T12:01:00.000Z",
      candidate: {
        schemaVersion: "1",
        candidateId: "candidate-replacement",
        targetVersion: "0.2.10",
        confirmationDigest: "d".repeat(64),
        executionToken: "e".repeat(64),
        issuedAt: "2026-06-30T12:01:00.000Z",
        expiresAt: "2026-06-30T12:11:00.000Z",
      },
    });
    const api = apiFor({
      report: replacement,
      status: sessionStatus({
        lastSession: session({
          phase: "failed",
          retryable: true,
          message: "Old candidate failed.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    expect(await screen.findByRole("button", { name: "Install update" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Retry update" })).toBeNull();
  });

  it("retains server-projected progress and reconnects after a transient poll failure", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({
      activeSession: session({ phase: "running", message: "Installing update.", cancelable: true }),
    });
    const recovered = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        message: "Update verified by the local Keiko backend.",
        cancelable: false,
      }),
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(new ApiError("INTERNAL", "temporary BFF outage", 503))
      .mockResolvedValueOnce(recovered);

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });
      reportClientDiagnosticMock.mockClear();
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(screen.getByText(/Reconnecting to the local Keiko backend/i)).toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeInTheDocument();
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith(
        "update-window: transient-poll-failed",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByText("Update verified by the local Keiko backend.")).toBeInTheDocument();
      expect(screen.queryByText(/Reconnecting to the local Keiko backend/i)).toBeNull();
      expect(api.fetchRemediationStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears unauthorized progress and reloads authoritative status after browser pairing", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({ activeSession: session() });
    const recovered = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        message: "Recovery verified by the local Keiko backend.",
        cancelable: false,
      }),
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(running)
      .mockRejectedValue(new ApiError("BROWSER_SESSION_REQUIRED", "Pairing required.", 401));
    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeVisible();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.getByRole("alert")).toHaveTextContent("The browser is not connected.");
      expect(screen.queryByRole("progressbar", { name: "Update progress" })).toBeNull();
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(2);
      await act(async () => {
        await redeemUpdateWindowPairing(() => {
          vi.mocked(api.fetchSessionStatus).mockResolvedValue(recovered);
        });
      });
      expect(screen.getByText("Recovery verified by the local Keiko backend.")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores an old unauthorized poll that arrives after the paired status", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({ activeSession: session() });
    const recovered = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        message: "Recovery verified by the newly paired backend.",
        cancelable: false,
      }),
    });
    let rejectOldPoll: (error: ApiError) => void = () => undefined;
    const oldPoll = new Promise<UpdateSessionStatus>((_resolve, reject) => {
      rejectOldPoll = reject;
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus).mockResolvedValueOnce(running).mockReturnValueOnce(oldPoll);
    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(2);
      await act(async () => {
        await redeemUpdateWindowPairing(() => {
          vi.mocked(api.fetchSessionStatus).mockResolvedValue(recovered);
        });
      });
      expect(screen.getByText("Recovery verified by the newly paired backend.")).toBeVisible();
      await act(async () => {
        rejectOldPoll(new ApiError("BROWSER_SESSION_REQUIRED", "Pairing required.", 401));
        await Promise.resolve();
      });
      expect(screen.getByText("Recovery verified by the newly paired backend.")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a startup-recovery-pending poll without replacing server-projected progress", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({
      activeSession: session({ phase: "running", message: "Installing update.", cancelable: true }),
    });
    const recovered = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        message: "Startup recovery verified the update.",
        cancelable: false,
      }),
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(
        new ApiError("STARTUP_RECOVERY_PENDING", "startup recovery is in progress", 409),
      )
      .mockResolvedValueOnce(recovered);

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(screen.getByText(/Reconnecting to the local Keiko backend/i)).toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByText("Startup recovery verified the update.")).toBeInTheDocument();
      expect(screen.queryByText(/Reconnecting to the local Keiko backend/i)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses remediation across progress polls and refreshes it on lifecycle transitions", async () => {
    vi.useFakeTimers();
    const impactReport = preflight({
      impact: {
        entries: [],
        releaseNoteBullets: ["Memory state requires repair."],
        affectedStateStores: ["memory-vault"],
        stateImpact: [
          {
            store: "memory-vault",
            description: "Memory state requires repair.",
            remediation: "repair-required",
            userActionRequired: true,
          },
        ],
        userActionRequired: true,
        remediations: ["repair-required"],
      },
    });
    const downloading = sessionStatus({
      activeSession: session({
        lifecycle: {
          phase: "downloading",
          progress: { completedBytes: 1, totalBytes: 100 },
          cancellationCutoff: "not-reached",
        },
      }),
    });
    const progressed = sessionStatus({
      activeSession: session({
        updatedAt: "2026-06-30T12:00:02.000Z",
        message: "Downloaded more bytes.",
        lifecycle: {
          phase: "downloading",
          progress: { completedBytes: 50, totalBytes: 100 },
          cancellationCutoff: "not-reached",
        },
      }),
    });
    const verifying = sessionStatus({
      activeSession: session({
        lifecycle: {
          phase: "verifying",
          progress: { completedBytes: 100, totalBytes: 100 },
          cancellationCutoff: "mutation-started",
        },
      }),
    });
    const completed = sessionStatus({
      lastSession: session({
        phase: "succeeded",
        lifecycle: {
          phase: "succeeded",
          progress: { completedBytes: 100, totalBytes: 100 },
          cancellationCutoff: "handoff-committed",
        },
        cancelable: false,
        restartRequired: false,
      }),
    });
    const api = apiFor({ report: impactReport, status: downloading });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(downloading)
      .mockResolvedValueOnce(progressed)
      .mockResolvedValueOnce(verifying)
      .mockResolvedValueOnce(completed);

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.prepareRemediationStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(api.prepareRemediationStatus).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute(
        "value",
        "50",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(api.prepareRemediationStatus).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(api.prepareRemediationStatus).toHaveBeenCalledTimes(3);
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling and shows recovery for a terminal typed poll response", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({
      activeSession: session({ phase: "running", message: "Installing update.", cancelable: true }),
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(
        new ApiError("CONTRACT_VALIDATION_FAILED", "Invalid update status response.", 502),
      );

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });

      expect(screen.getByRole("alert")).toHaveTextContent("Invalid update status response.");
      expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
      expect(screen.queryByText(/Reconnecting to the local Keiko backend/i)).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling when a successful status response contains malformed JSON", async () => {
    vi.useFakeTimers();
    const running = sessionStatus({
      activeSession: session({ phase: "running", message: "Installing update.", cancelable: true }),
    });
    const api = apiFor({ status: running });
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(new SyntaxError("Unexpected token in update status response"));

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Unexpected token in update status response",
      );
      expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
      expect(screen.queryByText(/Reconnecting to the local Keiko backend/i)).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an accepted start visible when the first status read loses the BFF", async () => {
    vi.useFakeTimers();
    const idle = sessionStatus();
    const accepted = session({ phase: "preparing", message: "Preparing accepted update." });
    const recovered = sessionStatus({ activeSession: accepted });
    const api = apiFor({ status: idle });
    vi.mocked(api.startSession).mockResolvedValueOnce(accepted);
    vi.mocked(api.fetchSessionStatus)
      .mockResolvedValueOnce(idle)
      .mockRejectedValueOnce(new TypeError("local BFF restarted"))
      .mockResolvedValueOnce(recovered);

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("button", { name: "Install update" })).toBeEnabled();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Install update" }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByText("Preparing accepted update.")).toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeInTheDocument();
      expect(screen.getByText(/Reconnecting to the local Keiko backend/i)).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Update status unavailable" })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByText("Preparing accepted update.")).toBeInTheDocument();
      expect(screen.queryByText(/Reconnecting to the local Keiko backend/i)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not infer acceptance or begin polling when the start mutation is rejected", async () => {
    vi.useFakeTimers();
    const api = apiFor({ status: sessionStatus() });
    vi.mocked(api.startSession).mockRejectedValueOnce(new TypeError("start request failed"));

    try {
      render(<UpdateWindow api={api} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: "Install update" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByRole("alert")).toHaveTextContent("start request failed");
      expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
      expect(screen.queryByRole("progressbar", { name: "Update progress" })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.fetchSessionStatus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders in-flight update progress as indeterminate", async () => {
    const api = apiFor({
      status: sessionStatus({
        activeSession: session({
          phase: "running",
          message: "Installing update.",
          cancelable: true,
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    const progress = await screen.findByRole("progressbar", { name: "Update progress" });
    expect(progress).not.toHaveAttribute("value");
    expect(progress).not.toHaveAttribute("aria-valuenow");
  });

  it("projects bounded progress and server-owned cancellation cutoff", async () => {
    const api = apiFor({
      status: sessionStatus({
        activeSession: session({
          phase: "running",
          cancelable: true,
          lifecycle: {
            phase: "activating",
            progress: { completedBytes: 30, totalBytes: 100 },
            cancellationCutoff: "mutation-started",
          },
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    const progress = await screen.findByRole("progressbar", { name: "Update progress" });
    expect(progress).toHaveAttribute("max", "100");
    expect(progress).toHaveAttribute("value", "30");
    expect(screen.queryByRole("button", { name: "Cancel update" })).toBeNull();
  });

  it("uses the displayed session target for restart verification when the report target is missing", async () => {
    const { targetVersion: omittedTargetVersion, ...reportWithoutTarget } = preflight();
    expect(omittedTargetVersion).toBe("0.2.10");
    const api = apiFor({
      report: reportWithoutTarget,
      status: sessionStatus({
        activeSession: session({
          phase: "restart-required",
          restartRequired: true,
          cancelable: false,
          message: "Restart Keiko to complete the update.",
        }),
      }),
    });

    render(<UpdateWindow api={api} />);

    const button = await screen.findByRole("button", { name: "Verify restart" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => {
      expect(api.verifyRestart).toHaveBeenCalledWith({ targetVersion: "0.2.10" });
    });
  });
});

it.each(["current", "degraded"] as const)(
  "startup and Updates cannot claim a newer release from critical severity alone (%s)",
  async (status) => {
    const report = preflight({
      currentVersion: "1.2.4",
      targetVersion: "1.2.4",
      updateAvailable: false,
      status,
      availabilityState: status,
      severity: "critical",
      userActionRequired: true,
      manualUpdateRequired: false,
      oneClickEligible: false,
    });
    const api = apiFor({ report });
    const rendered = render(
      <>
        <UpdateStartupNotice ready openUpdates={() => undefined} fetchReport={async () => report} />
        <UpdateWindow api={api} />
      </>,
    );
    try {
      const notice = await screen.findByRole("alert", { name: "Keiko update notification" });
      expect(notice).not.toHaveTextContent("Critical update available");
      const heading = await screen.findByRole("heading", { level: 2 });
      expect(heading).not.toHaveTextContent("Critical update available");
      expect(screen.queryByText("Update available", { exact: true })).toBeNull();
    } finally {
      rendered.unmount();
    }
  },
);

it("a real newer critical release remains visible in startup and Updates", async () => {
  const report = preflight({
    currentVersion: "1.2.4",
    targetVersion: "1.2.5",
    updateAvailable: true,
    status: "update-available",
    availabilityState: "update-available",
    severity: "critical",
    oneClickEligible: false,
  });
  const rendered = render(
    <>
      <UpdateStartupNotice ready openUpdates={() => undefined} fetchReport={async () => report} />
      <UpdateWindow api={apiFor({ report })} />
    </>,
  );
  try {
    expect(
      await screen.findByRole("alert", { name: "Keiko update notification" }),
    ).toHaveTextContent("Critical update available");
    expect(await screen.findByRole("heading", { level: 2 })).toHaveTextContent(
      "Critical update available",
    );
  } finally {
    rendered.unmount();
  }
});

describe("UpdateWindow for an npm installation", () => {
  function withoutClaim(overrides: Partial<UpdatePreflightReport>): UpdatePreflightReport {
    const report = preflight({ oneClickEligible: false, ...overrides });
    Reflect.deleteProperty(report, "candidate");
    Reflect.deleteProperty(report, "patchNotes");
    return report;
  }
  const notRead = withoutClaim({
    blockers: [
      {
        code: "release-impact-not-loaded",
        message: "What the new version changes has not been read yet.",
        severity: "normal",
        userActionRequired: false,
      },
    ],
  });
  const ready = session({
    phase: "restart-required",
    packageManager: "npm",
    lifecycle: {
      phase: "handoff-pending",
      progress: { completedBytes: 1, totalBytes: 1 },
      cancellationCutoff: "handoff-committed",
    },
    cancelable: false,
    restartRequired: true,
    message: "Restart Keiko.",
  });

  function readyApi(): UpdateWindowApi {
    return apiFor({ status: sessionStatus({ activeSession: ready }) });
  }

  const changedStore = {
    entries: [],
    releaseNoteBullets: [],
    affectedStateStores: ["ui-store-schema"],
    stateImpact: [
      {
        store: "ui-store-schema",
        description: "The change is forward-only.",
        remediation: "no-action-required",
        userActionRequired: false,
      },
    ],
    userActionRequired: false,
    remediations: ["no-action-required"],
  } as const;

  async function nextPoll(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
  }

  it("reads what the update changes when the window opens, once, and then offers it", async () => {
    const api = apiFor({ report: notRead });
    let finishReading!: (report: UpdatePreflightReport) => void;
    vi.mocked(api.checkPreflight).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReading = resolve;
        }),
    );
    const { container } = render(<UpdateWindow api={api} />);

    expect(await screen.findByText(/Keiko loads version 0\.2\.10/u)).toBeInTheDocument();
    expect(
      screen.getByText("Keiko reads what the new version changes before it offers to install it."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Manual update path")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    await act(async () => {
      finishReading(preflight());
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "Install update" })).toBeEnabled();
    expect(api.checkPreflight).toHaveBeenCalledTimes(1);
  });

  it("offers the update again to a person who went back to the old version", async () => {
    const api = apiFor({
      report: notRead,
      status: sessionStatus({
        lastSession: session({ phase: "succeeded", packageManager: "npm" }),
      }),
    });
    vi.mocked(api.checkPreflight).mockResolvedValue(
      preflight({ candidate: { ...preflight().candidate!, candidateId: "candidate-new" } }),
    );
    render(<UpdateWindow api={api} />);
    expect(await screen.findByRole("button", { name: "Install update" })).toBeEnabled();
    expect(screen.queryByText("Update installed")).toBeNull();
  });

  it.each([
    ["a manual update", { oneClickEligible: false, manualUpdateRequired: true }, "npm"],
    ["yarn", {}, "yarn"],
  ] as const)("does not promise a way back for %s", async (_name, patch, packageManager) => {
    const report = preflight({ ...patch, impact: changedStore });
    const status = sessionStatus({
      installMode: { ...sessionStatus().installMode, packageManager },
    });
    render(<UpdateWindow api={apiFor({ report, status })} />);
    expect(await screen.findByText("The change is forward-only.")).toBeInTheDocument();
    expect(screen.queryByText(/returns to the current one by itself/u)).toBeNull();
  });

  it("does not read the update again when the first reading failed", async () => {
    const api = apiFor({ report: notRead });
    render(<UpdateWindow api={api} />);
    await waitFor(() => {
      expect(api.checkPreflight).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByRole("button", { name: "Check again" })).toBeEnabled();
    expect(api.checkPreflight).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["package-manager-unavailable", /npm could not be started/u],
    ["package-folder-not-writable", /may not write to the folder/u],
    ["package-disk-space-low", /1\.5 GB of free disk space/u],
    ["package-sign-in-required", /asks for a sign-in/u],
    ["package-checksum-mismatch", /does not match its published checksum/u],
    ["package-unreadable", /could not be read/u],
    ["package-download-failed", /could not load the new version/u],
  ] as const)("names %s and the way by hand", async (code, reason) => {
    const report = withoutClaim({
      manualUpdateRequired: true,
      blockers: [{ code, message: "Server detail.", severity: "normal", userActionRequired: true }],
    });
    render(<UpdateWindow api={apiFor({ report })} />);
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(
      screen.getByText(isCommand(/npm install --global --ignore-scripts/u)),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install update" })).toBeNull();
  });

  it("says before the installation that a changed store may bar the way back", async () => {
    const report = preflight({ impact: changedStore });
    render(<UpdateWindow api={apiFor({ report })} />);
    expect(
      await screen.findByText(/returns to the current one by itself, as long as/u),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Install update" })).toBeEnabled();
  });

  it("says it also when the update needs a follow-up action", async () => {
    const report = preflight({ impact: changedStore });
    const planned = remediation({
      overallStatus: "pending",
      actions: [
        {
          actionId: "ui-store:restart",
          kind: "restart",
          store: "server-runtime",
          remediation: "restart-required",
          status: "pending",
          required: true,
          canRun: false,
          canDefer: false,
          userApprovalRequired: false,
          featureIds: [],
          scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
          message: "Restart Keiko.",
        },
      ],
    });
    render(<UpdateWindow api={apiFor({ report, remediation: planned })} />);
    expect(await screen.findByText("The change is forward-only.")).toBeInTheDocument();
    expect(screen.getByText(/returns to the current one by itself/u)).toBeInTheDocument();
    expect(screen.getByText("Restart Keiko.")).toBeInTheDocument();
  });

  it("asks for no restart once the new version runs and only a follow-up is open", async () => {
    const open = session({
      ...ready,
      restartRequired: false,
      lifecycle: { ...ready.lifecycle, phase: "remediation-required" },
    });
    render(<UpdateWindow api={apiFor({ status: sessionStatus({ activeSession: open }) })} />);
    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
    expect(screen.getByText(/Run or defer the follow-up action/u)).toBeInTheDocument();
    expect(screen.queryByText(/Finish with one restart/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "Verify restart" })).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("does not say that nothing changes while npm replaces the running installation", async () => {
    const replacing = session({
      packageManager: "npm",
      phase: "running",
      lifecycle: { ...session().lifecycle, phase: "activating" },
    });
    render(<UpdateWindow api={apiFor({ status: sessionStatus({ activeSession: replacing }) })} />);
    expect(await screen.findByRole("heading", { name: "Installing update" })).toBeInTheDocument();
    expect(screen.queryByText(/nothing changes for you/u)).toBeNull();
  });

  it("drops what the last check said when the installation starts", async () => {
    const api = apiFor({ report: notRead });
    vi.mocked(api.checkPreflight).mockResolvedValue(preflight());
    render(<UpdateWindow api={api} />);
    const install = await screen.findByRole("button", { name: "Install update" });
    expect(await screen.findByText(/A newer update is available/u)).toBeInTheDocument();
    fireEvent.click(install);
    await waitFor(() => {
      expect(screen.queryByText(/A newer update is available/u)).toBeNull();
    });
  });

  it.each([
    ["downloading", "running", "none", /installed beside the current one/u],
    ["staging", "running", "none", /new version is being checked/u],
    ["cancelled", "cancelled", "cancelled", /cancelled\. The current version is unchanged/u],
    ["failed", "failed", "non-zero-exit", /npm could not install Keiko 0\.2\.10/u],
    ["failed", "failed", "package-verification-failed", /not the version you reviewed/u],
    ["failed", "failed", "package-activation-failed", /installed version stays in use/u],
    ["failed", "failed", "package-files-in-use", /Close other Keiko windows and terminals/u],
    ["failed", "failed", "package-replaced-meanwhile", /Another version of Keiko was installed/u],
    ["failed", "failed", "package-preparation-failed", /could not write version 0\.2\.10/u],
    ["failed", "failed", "package-update-elsewhere", /Another Keiko from the same installation/u],
    ["failed", "failed", "timed-out", /npm could not install Keiko 0\.2\.10/u],
    ["failed", "failed", "spawn-error", /update to Keiko 0\.2\.10 did not finish/u],
    ["failed", "failed", "unsupported-install-mode", /update to Keiko 0\.2\.10 did not finish/u],
  ] as const)("says in its own words what %s (%s, %s) means", async (step, phase, reason, text) => {
    const current = session({
      phase,
      packageManager: "npm",
      failureReason: reason,
      lifecycle: { ...session().lifecycle, phase: step },
    });
    const status = sessionStatus(
      phase === "running" ? { activeSession: current } : { lastSession: current },
    );
    render(<UpdateWindow api={apiFor({ status })} />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText("Installing update.")).toBeNull();
  });

  it("restarts Keiko on request, waits for it and shows the finished update", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = readyApi();
      const { container } = render(<UpdateWindow api={api} />);
      const button = await screen.findByRole("button", { name: "Restart Keiko" });
      expect(screen.getByText(/A restart ends running answers and tasks/u)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Verify restart" })).toBeNull();
      expect(screen.getByText("Restart it yourself").closest("details")).not.toHaveAttribute(
        "open",
      );
      expect(await axe(container)).toHaveNoViolations();

      fireEvent.click(button);
      expect(await screen.findByText(/Keiko is restarting/u)).toBeInTheDocument();
      expect(button).toBeDisabled();
      vi.mocked(api.fetchPreflight).mockRejectedValueOnce(new TypeError("fetch failed"));
      await nextPoll();
      expect(screen.getByText(/Keiko is restarting/u)).toBeInTheDocument();

      vi.mocked(api.fetchSessionStatus).mockResolvedValue(
        sessionStatus({
          lastSession: session({ phase: "succeeded", packageManager: "npm" }),
        }),
      );
      await nextPoll();
      await nextPoll();
      expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
      expect(screen.queryByText(/Keiko is restarting/u)).toBeNull();
      expect(api.restart).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("points to the new window when the restarted Keiko no longer knows this one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = readyApi();
      render(<UpdateWindow api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart Keiko" }));
      await screen.findByText(/Keiko is restarting/u);
      vi.mocked(api.fetchPreflight).mockRejectedValue(
        new ApiError("NO_SESSION", "No session", 401),
      );
      await nextPoll();
      expect(
        await screen.findByRole("heading", { name: "Keiko has restarted" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the command when Keiko refuses or misses its own restart", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = readyApi();
      vi.mocked(api.restart).mockRejectedValueOnce(
        new ApiError("UPDATE_RESTART_UNAVAILABLE", "Unavailable", 409),
      );
      render(<UpdateWindow api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart Keiko" }));
      expect(await screen.findByText(/did not restart by itself/u)).toBeInTheDocument();
      expect(reportClientDiagnosticMock).toHaveBeenCalledWith("update-window: restart-refused");
      expect(screen.getByRole("button", { name: "Restart Keiko" })).toBeEnabled();

      fireEvent.click(screen.getByRole("button", { name: "Restart Keiko" }));
      expect(await screen.findByText(/Keiko is restarting/u)).toBeInTheDocument();
      expect(screen.getByText("Restart it yourself").closest("details")).not.toHaveAttribute(
        "open",
      );
      for (let poll = 0; poll < 26; poll += 1) await nextPoll();
      expect(screen.getByText(/did not restart by itself/u)).toBeInTheDocument();
      expect(screen.getByText("Restart it yourself").closest("details")).toHaveAttribute("open");
      expect(screen.getByRole("button", { name: "Restart Keiko" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for a Keiko that never comes back and shows the command", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api = readyApi();
      render(<UpdateWindow api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart Keiko" }));
      await screen.findByText(/Keiko is restarting/u);
      vi.mocked(api.fetchPreflight).mockRejectedValue(new TypeError("fetch failed"));
      for (let poll = 0; poll < 60; poll += 1) await nextPoll();
      expect(screen.getByText(/Keiko is restarting/u)).toBeInTheDocument();
      for (let poll = 0; poll < 14; poll += 1) await nextPoll();
      expect(screen.getByText(/Keiko does not answer yet/u)).toBeInTheDocument();
      expect(screen.getByText("Restart it yourself").closest("details")).toHaveAttribute("open");
      expect(screen.queryByText(/Reconnecting to the local/u)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names another running Keiko, and shows what is true when nothing waits any more", async () => {
    const api = readyApi();
    vi.mocked(api.restart)
      .mockRejectedValueOnce(new ApiError("UPDATE_RESTART_OTHER_RUNNING", "Running", 409))
      .mockRejectedValueOnce(new ApiError("UPDATE_RESTART_NOT_PENDING", "Nothing", 409));
    render(<UpdateWindow api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart Keiko" }));
    expect(await screen.findByText(/Another Keiko from the same installation/u)).toBeVisible();
    expect(screen.getByText("Restart it yourself").closest("details")).not.toHaveAttribute("open");

    vi.mocked(api.fetchSessionStatus).mockResolvedValue(
      sessionStatus({ lastSession: session({ phase: "succeeded", packageManager: "npm" }) }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restart Keiko" }));
    expect(await screen.findByRole("heading", { name: "Update installed" })).toBeInTheDocument();
  });

  it("tells a person who started Keiko in a terminal to stop it there first", async () => {
    const preview = session().restartCommandPreview!;
    const status = sessionStatus({
      activeSession: session({
        phase: "restart-required",
        packageManager: "npm",
        restartRequired: true,
        restartCommandPreview: { ...preview, args: ["start"], label: "keiko start --port 1990" },
      }),
    });
    render(<UpdateWindow api={apiFor({ status })} />);
    expect(await screen.findByText(/First stop Keiko in the terminal/u)).toBeVisible();
    expect(screen.getByText(isCommand("keiko start --port 1990"))).toBeVisible();
    expect(screen.queryByRole("button", { name: "Restart Keiko" })).toBeNull();
  });

  it("keeps a failure visible although its one-time offer was renewed meanwhile", async () => {
    const failed = session({
      phase: "failed",
      packageManager: "npm",
      failureReason: "non-zero-exit",
      retryable: true,
    });
    const report = preflight({
      candidate: { ...preflight().candidate!, candidateId: "candidate-renewed" },
    });
    render(
      <UpdateWindow api={apiFor({ report, status: sessionStatus({ lastSession: failed }) })} />,
    );
    expect(await screen.findByRole("button", { name: "Retry update" })).toBeEnabled();
    expect(screen.getByText(/npm could not install Keiko/u)).toBeInTheDocument();
  });

  it("keeps the server's words while npm replaces an installation it cannot stand beside", async () => {
    const running = session({
      phase: "running",
      packageManager: "npm",
      message: "Package-manager update is running.",
      lifecycle: {
        ...session().lifecycle,
        phase: "activating",
        cancellationCutoff: "mutation-started",
      },
    });
    render(<UpdateWindow api={apiFor({ status: sessionStatus({ activeSession: running }) })} />);
    expect(await screen.findByText("Package-manager update is running.")).toBeInTheDocument();
    expect(screen.queryByText(/beside the current one/u)).toBeNull();
  });
});
