import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
  type SecurityLogEvent,
} from "@oscharko-dev/keiko-security";

import {
  WINDOWS_RFC3161_VERIFIER_SOURCE,
  resolveWindowsAuthenticodeSystem,
  validateWindowsAuthenticodeVerifierAssembly,
  windowsAuthenticodeIdentityScript,
  windowsAuthenticodePublisherIdentityScript,
  windowsAuthenticodeVerifierAssemblyInput,
  windowsAuthenticodeVerifierLoaderScript,
  windowsPublisherIdentityMatches,
  windowsPublisherIdentityMatchesAsync,
  windowsSignerIdentity,
  type WindowsAuthenticodeCommandRunner,
  type WindowsAuthenticodeSystemOptions,
} from "./windowsPortableAuthenticode.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const SYSTEM_OPTIONS: WindowsAuthenticodeSystemOptions = {
  env: { SystemRoot: String.raw`D:\Windows` },
  existsAsFile: () => true,
  identityCheck: () => true,
};

const HAS_POWERSHELL =
  spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]).status === 0;
// Loading the producer SignedCms verifier can block in Apple's Security framework. The runtime
// DER-only probe remains active on macOS; full producer parity runs on Linux and Windows.
const HAS_PARITY_POWERSHELL = HAS_POWERSHELL && process.platform !== "darwin";
// Each probe runs pwsh through spawnSync, which blocks this worker until pwsh exits, and the parity
// probe also compiles the producer source with Add-Type. A test must therefore allow its probe's own
// budget: under the 15 s suite default, a parity probe that finished in 30.7 s on a loaded CI runner
// (well inside its budget) still failed as a timeout. The margin lets a probe that overruns its
// budget fail with its own error, not the runner's.
const RUNTIME_DER_PROBE_TIMEOUT_MS = 30_000;
const PARITY_PROBE_TIMEOUT_MS = 60_000;
const PROBE_TEST_MARGIN_MS = 10_000;
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PRODUCER_RFC3161_SOURCE = readFileSync(
  resolve(REPOSITORY_ROOT, "scripts/windows-portable-rfc3161.cs"),
  "utf8",
);
const SIGNATURE_HEX = "010203";
const NONCANONICAL_OID_TST_INFO =
  "304d02010106022a033030300c060a608648800165030402010420" +
  "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81" +
  "020101180f32303236303930353030303030305a";
const CANONICAL_TST_INFO =
  "304c02010106022a03302f300b06096086480165030402010420" +
  "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81" +
  "020101180f32303236303930353030303030305a";
const FRACTIONAL_TST_INFO = CANONICAL_TST_INFO.replace("304c", "304e").replace(
  "180f32303236303930353030303030305a",
  "181132303236303930353030303030302e315a",
);
const TRAILING_ZERO_TST_INFO = FRACTIONAL_TST_INFO.replace("2e315a", "2e305a");

interface Rfc3161ParityEvidence {
  readonly canonical: readonly [boolean, boolean];
  readonly fractional: readonly [boolean, boolean];
  readonly noncanonicalOid: readonly [boolean, boolean];
  readonly oid: string;
  readonly producerOid: string;
  readonly trailingZero: readonly [boolean, boolean];
}

interface RuntimeDerEvidence {
  readonly canonical: boolean;
  readonly fractional: boolean;
  readonly noncanonicalOid: boolean;
  readonly oid: string;
  readonly trailingZero: boolean;
}

function powershellJsonProbe(sources: readonly string[], script: string, timeout: number): unknown {
  const result = spawnSync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", input: JSON.stringify(sources), timeout },
  );
  if (result.status !== 0) throw new Error(result.stderr || "RFC3161 DER probe failed");
  return JSON.parse(result.stdout) as unknown;
}

function runtimeDerEvidence(): RuntimeDerEvidence {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$sources=@([Console]::In.ReadToEnd()|ConvertFrom-Json)",
    "[Reflection.Assembly]::Load([Convert]::FromBase64String($sources[0]))|Out-Null",
    `function Test-RuntimeTst([string]$hex){[Keiko.Portable.Runtime.Rfc3161]::VerifyTstInfo([Convert]::FromHexString($hex),[Convert]::FromHexString('${SIGNATURE_HEX}'))}`,
    "$oidBytes=[Convert]::FromHexString('0603883703')",
    `$result=[ordered]@{canonical=(Test-RuntimeTst '${CANONICAL_TST_INFO}');fractional=(Test-RuntimeTst '${FRACTIONAL_TST_INFO}');noncanonicalOid=(Test-RuntimeTst '${NONCANONICAL_OID_TST_INFO}');trailingZero=(Test-RuntimeTst '${TRAILING_ZERO_TST_INFO}');oid=[Keiko.Portable.Runtime.Rfc3161]::DecodeOid($oidBytes)}`,
    "$result|ConvertTo-Json -Compress",
  ].join(";");
  return powershellJsonProbe(
    [windowsAuthenticodeVerifierAssemblyInput()],
    script,
    RUNTIME_DER_PROBE_TIMEOUT_MS,
  ) as RuntimeDerEvidence;
}

function rfc3161ParityEvidence(): Rfc3161ParityEvidence {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$sources=@([Console]::In.ReadToEnd()|ConvertFrom-Json)",
    "[Reflection.Assembly]::Load([Convert]::FromBase64String($sources[0]))|Out-Null",
    "$refs=[string][AppContext]::GetData('TRUSTED_PLATFORM_ASSEMBLIES') -split [IO.Path]::PathSeparator",
    "Add-Type -TypeDefinition $sources[1] -ReferencedAssemblies $refs",
    `function Test-ProducerParity([string]$hex){$bytes=[Convert]::FromHexString($hex);$signature=[Convert]::FromHexString('${SIGNATURE_HEX}');$runtime=[Keiko.Portable.Runtime.Rfc3161]::VerifyTstInfo($bytes,$signature);$method=[Keiko.Portable.WindowsPortableRfc3161].GetMethod('TryReadTstInfo',[Reflection.BindingFlags]'NonPublic,Static');$invokeArgs=[object[]]@($bytes,$signature,[DateTimeOffset]::MinValue);try{$producer=[bool]$method.Invoke($null,$invokeArgs)}catch{$producer=$false};return @($runtime,$producer)}`,
    `$oidBytes=[Convert]::FromHexString('0603883703')`,
    "$oidReader=[System.Formats.Asn1.AsnReader]::new($oidBytes,[System.Formats.Asn1.AsnEncodingRules]::DER)",
    `$result=[ordered]@{canonical=(Test-ProducerParity '${CANONICAL_TST_INFO}');fractional=(Test-ProducerParity '${FRACTIONAL_TST_INFO}');noncanonicalOid=(Test-ProducerParity '${NONCANONICAL_OID_TST_INFO}');trailingZero=(Test-ProducerParity '${TRAILING_ZERO_TST_INFO}');oid=[Keiko.Portable.Runtime.Rfc3161]::DecodeOid($oidBytes);producerOid=$oidReader.ReadObjectIdentifier()}`,
    "$result|ConvertTo-Json -Compress",
  ].join(";");
  return powershellJsonProbe(
    [windowsAuthenticodeVerifierAssemblyInput(), PRODUCER_RFC3161_SOURCE],
    script,
    PARITY_PROBE_TIMEOUT_MS,
  ) as Rfc3161ParityEvidence;
}

function signerRunner(...identities: readonly string[]): {
  readonly commands: string[];
  readonly run: WindowsAuthenticodeCommandRunner;
} {
  const commands: string[] = [];
  let index = 0;
  return {
    commands,
    run: (command): ReturnType<WindowsAuthenticodeCommandRunner> => {
      commands.push(command);
      return {
        status: 0,
        stderr: "",
        stdout: identities[index++] ?? "",
      };
    },
  };
}

describe("Windows portable Authenticode identity", (): void => {
  it.each([
    ["signer", windowsAuthenticodeIdentityScript()],
    ["publisher", windowsAuthenticodePublisherIdentityScript()],
  ] as const)("resolves every %s cmdlet without a module search", (kind, script) => {
    expect(script).toMatch(/^\$PSModuleAutoLoadingPreference\s*=\s*'None';/u);
    expect(script).toContain(
      'Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop',
    );
    expect(script).toContain(
      "Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath",
    );
    expect(script).not.toMatch(
      /(?:^|[^\\])(?:Get-AuthenticodeSignature|Get-Item|Get-ChildItem|Write-Output|Out-Null)\b|PSModulePath|Get-CimInstance/u,
    );
    if (kind === "publisher") {
      expect(script).toContain(
        'Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop',
      );
      expect(script).toContain("Microsoft.PowerShell.Management\\Get-ChildItem -LiteralPath Cert:");
      expect(script).toContain(
        "Microsoft.PowerShell.Management\\Get-Item -LiteralPath $env:KEIKO_SIGNER_TARGET",
      );
      expect(script).not.toContain("$args[0]");
      const guard = script.indexOf(
        "$ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'",
      );
      expect(guard).toBeGreaterThan(0);
      expect(guard).toBeLessThan(script.indexOf("[Console]::In"));
    }
  });

  it("keeps PowerShell boolean operators separated across script fragments", (): void => {
    const script = windowsAuthenticodeIdentityScript();

    expect(script).toContain("$s.SignerCertificate -or $null");
    expect(script).not.toContain("$s.SignerCertificate-or");
    expect(script).toMatch(/;\$s\.SignerCertificate\.Thumbprint$/u);
    expect(script).toContain("Get-AuthenticodeSignature -LiteralPath $env:KEIKO_SIGNER_TARGET");
    expect(script).not.toContain("::");
  });

  it("derives durable publisher identity from chain, code-signing, subscriber EKU, and timestamp checks", (): void => {
    const script = windowsAuthenticodePublisherIdentityScript();

    expect(script).toContain("X509Chain");
    expect(script).toContain("1.3.6.1.5.5.7.3.3");
    expect(script).toContain("311[.]97");
    expect(script).toContain("1.3.6.1.5.5.7.3.8");
    expect(script).toContain("TimeStamperCertificate");
    expect(script).toContain("SignerCertificate.Thumbprint");
    expect(script).toContain("GenerationTimes[0]");
    expect(script).toContain("LocalMachine\\AuthRoot");
    expect(script).toContain("[Reflection.Assembly]::Load($b)");
    expect(script).not.toContain("Add-Type");
    expect(script).not.toContain(WINDOWS_RFC3161_VERIFIER_SOURCE);
    expect(script).not.toContain("IgnoreNotTimeValid");
  });

  it("uses unambiguous publisher helper names for both certificate chains", () => {
    const script = windowsAuthenticodePublisherIdentityScript();
    expect(Array.from(script.matchAll(/\bfunction\s+([^\s(]+)/giu), (match) => match[1])).toEqual([
      "Get-KeikoSignerUsage",
      "Test-KeikoTrustedRoot",
      "Get-KeikoTrustedRoot",
    ]);
    expect(windowsAuthenticodeIdentityScript()).not.toMatch(/\bfunction\s/iu);
    expect(script).toContain("$sr=Get-KeikoTrustedRoot $s.SignerCertificate");
    expect(script).toContain("$tr=Get-KeikoTrustedRoot $q.Certificates[0]");
  });

  it("keeps the OID insertion index out of the publisher thumbprint", () => {
    expect(windowsAuthenticodePublisherIdentityScript()).toContain(
      "$null=$x.ChainPolicy.ApplicationPolicy.Add(",
    );
  });

  it.runIf(process.platform === "win32")(
    "returns one value from Windows chain setup",
    () => {
      // Exercise the real chain policy up to the online build. No trust store or network query.
      const script = windowsAuthenticodePublisherIdentityScript();
      const start = script.indexOf("function Get-KeikoTrustedRoot(");
      const end = script.indexOf("if(-not $x.Build", start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const system = resolveWindowsAuthenticodeSystem();
      const setup = script.slice(0, script.indexOf("$n="));
      const probe =
        "$ExecutionContext.SessionState.LanguageMode;" +
        setup +
        script.slice(start, end) +
        "'thumbprint'}finally{$x.Dispose()}};" +
        "Get-KeikoTrustedRoot $null ([DateTimeOffset]::UtcNow) '1.3.6.1.5.5.7.3.3'";
      const result = spawnSync(
        system.command,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", probe],
        { encoding: "utf8", env: system.env, timeout: RUNTIME_DER_PROBE_TIMEOUT_MS },
      );
      expect(result.stderr).toBe("");
      if (result.stdout.trim() === "ConstrainedLanguage") {
        expect(result.status).toBe(1);
        return;
      }
      expect(result.status).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/u)).toEqual(["FullLanguage", "thumbprint"]);
    },
    RUNTIME_DER_PROBE_TIMEOUT_MS + PROBE_TEST_MARGIN_MS,
  );

  it("binds the precompiled verifier to exact source and assembly hashes", (): void => {
    const input = windowsAuthenticodeVerifierAssemblyInput();
    const loader = windowsAuthenticodeVerifierLoaderScript();

    expect(validateWindowsAuthenticodeVerifierAssembly(input)).toBe(input);
    expect(() => validateWindowsAuthenticodeVerifierAssembly(input.slice(0, -4))).toThrow(
      "Windows Authenticode verifier asset is invalid",
    );
    expect(() => validateWindowsAuthenticodeVerifierAssembly(`A${input.slice(1)}`)).toThrow(
      "Windows Authenticode verifier asset is invalid",
    );
    expect(loader).toContain("[Console]::In");
    expect(loader).toContain("$r.Peek() -ne -1");
    expect(loader).toContain("$null=[Reflection.Assembly]::Load($b)");
    expect(loader).not.toContain("Add-Type");
  });

  it("embeds the producer-equivalent RFC3161 SHA-256 and historical-time gates", (): void => {
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain(
      'LegacyCounterSignatureOid = "1.2.840.113549.1.9.6"',
    );
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain('Sha256Oid = "2.16.840.1.101.3.4.2.1"');
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain("FixedTimeEquals(observed, expected)");
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain(
      "chain.ChainPolicy.VerificationTime = generationTime.UtcDateTime",
    );
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain("found.EnhancedKeyUsages.Count == 1");
    expect(WINDOWS_RFC3161_VERIFIER_SOURCE).toContain("!extension.Critical");
  });

  it.skipIf(!HAS_POWERSHELL)(
    "rejects non-canonical DER and decodes a multibyte first OID arc in the runtime verifier",
    (): void => {
      expect(runtimeDerEvidence()).toEqual({
        canonical: true,
        fractional: true,
        noncanonicalOid: false,
        oid: "2.999.3",
        trailingZero: false,
      });
    },
    RUNTIME_DER_PROBE_TIMEOUT_MS + PROBE_TEST_MARGIN_MS,
  );

  it.skipIf(!HAS_PARITY_POWERSHELL)(
    "matches the producer on canonical OIDs and DER GeneralizedTime boundaries",
    (): void => {
      const evidence = rfc3161ParityEvidence();

      expect(evidence.canonical).toEqual([true, true]);
      expect(evidence.fractional).toEqual([true, true]);
      expect(evidence.noncanonicalOid).toEqual([false, false]);
      expect(evidence.trailingZero).toEqual([false, false]);
      expect(evidence.oid).toBe("2.999.3");
      expect(evidence.producerOid).toBe(evidence.oid);
    },
    PARITY_PROBE_TIMEOUT_MS + PROBE_TEST_MARGIN_MS,
  );

  it("rejects private-root substitution at the runtime publisher boundary", (): void => {
    const script = windowsAuthenticodePublisherIdentityScript();

    expect(script).toContain("Get-ChildItem -LiteralPath Cert:\\LocalMachine\\AuthRoot");
    expect(script).toContain("if(-not (Test-KeikoTrustedRoot $z)){return $null}");
    expect(script).toContain("$r -ne $sr -or $l -ne $sl");
  });

  it("uses the fixed system verifier and accepts only the trusted launcher's signer", (): void => {
    const signer = "A".repeat(40);
    const matching = signerRunner(signer, signer);

    expect(
      windowsPublisherIdentityMatches("Keiko.exe", "helper.exe", matching.run, SYSTEM_OPTIONS),
    ).toBe(true);
    const expectedCommand = resolveWindowsAuthenticodeSystem(SYSTEM_OPTIONS).command;
    expect(matching.commands).toEqual([expectedCommand, expectedCommand]);

    const mismatching = signerRunner(signer, "B".repeat(40));
    expect(
      windowsPublisherIdentityMatches("Keiko.exe", "helper.exe", mismatching.run, SYSTEM_OPTIONS),
    ).toBe(false);
  });

  it.each([
    { status: 1, stderr: "", stdout: "A".repeat(40) },
    { status: 0, stderr: "failure", stdout: "A".repeat(40) },
    { status: 0, stderr: "", stdout: "not-a-thumbprint" },
  ])("rejects invalid signer output %#", (result): void => {
    expect(
      windowsSignerIdentity(
        "helper.exe",
        (): ReturnType<WindowsAuthenticodeCommandRunner> => result,
        SYSTEM_OPTIONS,
      ),
    ).toBeUndefined();
  });

  it("supports the same signer binding through a nonblocking command port", async (): Promise<void> => {
    const signer = "A".repeat(40);
    const results = [signer, signer];
    let index = 0;

    await expect(
      windowsPublisherIdentityMatchesAsync(
        "Keiko.exe",
        "helper.exe",
        (): Promise<ReturnType<WindowsAuthenticodeCommandRunner>> =>
          Promise.resolve({
            status: 0,
            stderr: "",
            stdout: results[index++] ?? "",
          }),
        SYSTEM_OPTIONS,
      ),
    ).resolves.toBe(true);
  });

  it.each([
    { status: 1, stderr: "", stdout: "A".repeat(40) },
    { status: 0, stderr: "failure", stdout: "A".repeat(40) },
    { status: 0, stderr: "", stdout: "not-a-thumbprint" },
  ])(
    "rejects invalid signer output through the nonblocking command port %#",
    async (result): Promise<void> => {
      await expect(
        windowsPublisherIdentityMatchesAsync(
          "Keiko.exe",
          "helper.exe",
          (): Promise<ReturnType<WindowsAuthenticodeCommandRunner>> => Promise.resolve(result),
          SYSTEM_OPTIONS,
        ),
      ).resolves.toBe(false);
    },
  );

  it.each([
    { status: 1, stderr: "", stdout: "A".repeat(40) },
    { status: 0, stderr: "failure", stdout: "A".repeat(40) },
    { status: 0, stderr: "", stdout: "" },
    { status: 0, stderr: "", stdout: "not-a-thumbprint" },
  ])(
    "rejects invalid helper output through the nonblocking command port %#",
    async (result): Promise<void> => {
      const results = [{ status: 0, stderr: "", stdout: "A".repeat(40) }, result];
      let index = 0;

      await expect(
        windowsPublisherIdentityMatchesAsync(
          "Keiko.exe",
          "helper.exe",
          (): Promise<ReturnType<WindowsAuthenticodeCommandRunner>> =>
            Promise.resolve(results[index++] ?? result),
          SYSTEM_OPTIONS,
        ),
      ).resolves.toBe(false);
    },
  );

  it("rejects a nonblocking helper signed by a different publisher", async (): Promise<void> => {
    const results = ["A".repeat(40), "B".repeat(40)];
    let index = 0;

    await expect(
      windowsPublisherIdentityMatchesAsync(
        "Keiko.exe",
        "helper.exe",
        (): Promise<ReturnType<WindowsAuthenticodeCommandRunner>> =>
          Promise.resolve({
            status: 0,
            stderr: "",
            stdout: results[index++] ?? "",
          }),
        SYSTEM_OPTIONS,
      ),
    ).resolves.toBe(false);
  });

  it("loads lazily and emits body-free evidence when the system root is refused", (): void => {
    const events: SecurityLogEvent[] = [];
    const hostileRoot = String.raw`D:\workspace\planted-windows`;

    expect(() =>
      resolveWindowsAuthenticodeSystem({
        env: { SystemRoot: hostileRoot },
        identityCheck: () => false,
        securityLogSink: {
          write: (event): void => {
            events.push(event);
          },
        },
      }),
    ).toThrow(WindowsSystemDirectoryError);
    expect(events).toEqual([
      expect.objectContaining({
        category: "security",
        correlationId: "unknown-correlation-id",
        errorKind: "unsafe-target",
        extra: {
          completeness: "complete",
          loss: "none",
          failure: "system-directory-refused",
        },
        level: "warn",
        op: "portable.windows-authenticode.system-binary-refused",
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(hostileRoot);
    const persisted = expectActivityLogProof(
      "portable.windows-authenticode.system-binary-refused.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ failure: "system-directory-refused" });
  });

  it("reports executable inspection exhaustion as unavailability under an approved root", () => {
    const events: SecurityLogEvent[] = [];
    expect(() =>
      resolveWindowsAuthenticodeSystem({
        env: { SystemRoot: "D:\\Windows" },
        identityCheck: () => true,
        existsAsFile: () => {
          throw Object.assign(new Error("PRIVATE_inspection_directory"), { code: "EMFILE" });
        },
        securityLogSink: {
          write: (event): void => {
            events.push(event);
          },
        },
      }),
    ).toThrow(WindowsSystemBinaryMissingError);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      errorKind: "unavailable",
      extra: { failure: "system-binary-missing" },
    });
    expect(JSON.stringify(events)).not.toContain("PRIVATE_inspection_directory");
  });

  it("emits body-free diagnostic evidence when a trusted system binary is missing", (): void => {
    const events: SecurityLogEvent[] = [];
    const trustedRoot = String.raw`D:\Windows`;

    expect(() =>
      resolveWindowsAuthenticodeSystem({
        env: { SystemRoot: trustedRoot },
        existsAsFile: () => false,
        identityCheck: () => true,
        securityLogSink: {
          write: (event): void => {
            events.push(event);
          },
        },
      }),
    ).toThrow(WindowsSystemBinaryMissingError);
    expect(events).toEqual([
      expect.objectContaining({
        category: "security",
        correlationId: "unknown-correlation-id",
        errorKind: "unavailable",
        extra: {
          completeness: "complete",
          loss: "none",
          failure: "system-binary-missing",
        },
        level: "error",
        op: "portable.windows-authenticode.system-binary-refused",
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(trustedRoot);
    const persisted = expectActivityLogProof(
      "portable.windows-authenticode.system-binary-refused.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ failure: "system-binary-missing" });
  });
});
