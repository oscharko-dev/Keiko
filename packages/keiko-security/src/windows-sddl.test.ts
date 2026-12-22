import { describe, expect, it } from "vitest";
import {
  evaluateWindowsDirectorySecurityDescriptor,
  evaluateWindowsSecurityDescriptor,
  type WindowsDescriptorVerdict,
} from "./windows-security-descriptor.js";
import { windowsDescriptorFromSddl } from "./windows-sddl.js";
import { checkProperty, type Random } from "../../../tests/support/property-testing.js";

const USER = "S-1-5-21-1-2-3-1001";
const PRINCIPAL = { userSid: USER, tokenOwnerSid: USER };
const PRIVATE = `O:${USER}G:${USER}D:PAI(A;;FA;;;${USER})(A;;FA;;;SY)(A;;FA;;;BA)`;

function verdict(sddl: string, foreignAccess: "read" | "none" = "read"): string {
  const bytes = windowsDescriptorFromSddl(sddl);
  if (bytes === undefined) return "outside the grammar";
  return told(evaluateWindowsSecurityDescriptor(bytes, PRINCIPAL, foreignAccess));
}

function told(answer: WindowsDescriptorVerdict): string {
  return answer.kind === "refused" ? answer.reason : answer.kind;
}

describe("a security descriptor read as text", () => {
  it("accepts a file only the user, SYSTEM and Administrators can reach", () => {
    expect(verdict(PRIVATE, "none")).toBe("owner-private");
  });

  it.each([
    ["everyone may write", "(A;;FW;;;WD)", "foreign-write"],
    ["an inherited entry lets users modify", "(A;ID;0x1301bf;;;BU)", "foreign-write"],
    ["another account may delete", "(A;;SD;;;S-1-5-21-1-2-3-1002)", "foreign-write"],
    ["a domain group may write", "(A;;FA;;;DA)", "foreign-write"],
    ["a conditional entry exists", "(XA;;FR;;;WD;(@User.a==1))", "outside the grammar"],
    ["a conditional entry without a nested bracket exists", "(XA;;FR;;;WD;x)", "unsupported-ace"],
    ["an object entry exists", "(OA;;FR;ab;;WD)", "unsupported-ace"],
    ["a right is unknown", "(A;;ZZ;;;WD)", "outside the grammar"],
    ["a right is missing", "(A;;;;;WD)", "outside the grammar"],
    ["a flag is unknown", "(A;ZZ;FR;;;WD)", "outside the grammar"],
    ["an account is missing", "(A;;FR;;;)", "outside the grammar"],
  ])("refuses a file when %s", (_label, ace, expected) => {
    expect(verdict(`${PRIVATE}${ace}`)).toBe(expected);
  });

  it.each([
    ["readers", "(A;;FR;;;WD)", "read", "owner-private"],
    ["readers of a secret", "(A;;FR;;;WD)", "none", "foreign-access"],
    ["a denied writer", "(D;;FA;;;WD)", "none", "owner-private"],
    ["an entry only for later children", "(A;OICIIO;FA;;;WD)", "read", "owner-private"],
  ] as const)("judges %s as the binary form is judged", (_label, ace, access, expected) => {
    expect(verdict(`${PRIVATE}${ace}`, access)).toBe(expected);
  });

  it.each([
    ["no DACL", `O:${USER}G:${USER}`],
    ["a DACL that controls nothing", `O:${USER}D:NO_ACCESS_CONTROL`],
  ])("refuses %s: everybody has every access", (_label, sddl) => {
    expect(verdict(sddl)).toBe("null-dacl");
  });

  it.each([
    ["another account", "S-1-5-21-1-2-3-1002"],
    ["an account named relative to its domain", "LA"],
    ["Administrators, for a process that is not known to be elevated", "BA"],
  ])("refuses a file owned by %s", (_label, owner) => {
    expect(verdict(`O:${owner}D:(A;;FA;;;${USER})`)).toBe("foreign-owner");
  });

  it.each([
    "",
    "O:",
    `G:${USER}D:(A;;FA;;;${USER})`,
    `${PRIVATE} `,
    `${PRIVATE}S:(AU;SA;FA;;;WD)`,
    `O:${USER}D:X(A;;FA;;;${USER})`,
    `O:${USER}D:NO_ACCESS_CONTROL(A;;FA;;;${USER})`,
    `O:${USER}D:(A;;FA;;;${USER}`,
    `O:S-1-5-21-4294967296D:(A;;FA;;;${USER})`,
  ])("does not guess at %j", (sddl) => {
    expect(windowsDescriptorFromSddl(sddl)).toBeUndefined();
  });

  it("reads the drive root and user folders of a stock Windows", () => {
    const installer = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    const root = `O:${installer}G:${installer}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`;
    const users = `O:SYG:SYD:PAI(A;OICI;0x1200a9;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)`;
    const programData = `O:SYG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;GA;;;CO)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)`;
    const ancestor = (sddl: string): string =>
      told(
        evaluateWindowsDirectorySecurityDescriptor(
          windowsDescriptorFromSddl(sddl) ?? new Uint8Array(),
          PRINCIPAL,
          "directory-ancestor",
        ),
      );
    expect([root, users, programData].map(ancestor)).toEqual([
      "owner-private",
      "owner-private",
      "foreign-write",
    ]);
  });

  it("never throws, and no foreign write in any place or notation passes", async () => {
    const foreign = ["WD", "AU", "BU", "DA", "LA", "S-1-5-21-1-2-3-1002", "S-1-15-2-1"];
    const writes = ["FA", "FW", "GA", "GW", "SD", "WD", "WO", "DC", "0x2", "0x10000", "FRSD"];
    const trusted = [`(A;;FA;;;${USER})`, "(A;ID;FA;;;SY)", "(A;OICI;FA;;;BA)", "(A;;FR;;;WD)"];
    await checkProperty({
      name: "a foreign write in SDDL is refused",
      generate: (random: Random) => {
        const aces = Array.from({ length: random.integer(0, 6) }, () => random.pick(trusted));
        const flags = random.pick(["", "ID", "OICI", "CI"]);
        const bad = `(A;${flags};${random.pick(writes)};;;${random.pick(foreign)})`;
        aces.splice(random.integer(0, aces.length), 0, bad);
        return `O:${USER}D:${random.pick(["", "P", "AI", "PAI"])}${aces.join("")}`;
      },
      property: (sddl) => {
        expect(verdict(sddl)).toBe("foreign-write");
      },
    });
    await checkProperty({
      name: "damaged SDDL is never owner-private with a foreign writer",
      generate: (random: Random) => {
        const text = `${PRIVATE}(A;;FA;;;WD)`;
        const at = random.integer(0, text.length - 1);
        return text.slice(0, at) + random.pick(["", ";", "(", ")", "0", "Z"]) + text.slice(at + 1);
      },
      property: (sddl) => {
        // Only damage to the last entry itself can remove its foreign writer.
        const intact = sddl.endsWith("(A;;FA;;;WD)");
        expect(intact && verdict(sddl) === "owner-private").toBe(false);
      },
    });
  });
});
