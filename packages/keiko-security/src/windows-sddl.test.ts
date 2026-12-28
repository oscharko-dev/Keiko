import { describe, expect, it } from "vitest";
import {
  appContainerDirectoryReadGranted,
  evaluateWindowsDirectorySecurityDescriptor,
  evaluateWindowsSecurityDescriptor,
  parseSidBytes,
  type WindowsDescriptorVerdict,
} from "./windows-security-descriptor.js";
import { windowsDescriptorFromSddl } from "./windows-sddl.js";
import { checkProperty, type Random } from "../../../tests/support/property-testing.js";

const USER = "S-1-5-21-1-2-3-1001";
const PRINCIPAL = { userSid: USER, tokenOwnerSid: USER };
const PRIVATE = `O:${USER}G:${USER}D:PAI(A;;FA;;;${USER})(A;;FA;;;SY)(A;;FA;;;BA)`;

describe("existing AppContainer directory access", () => {
  it.each([
    ["applies to the directory and its files", "(A;;0x1200a9;;;AC)(A;OICIIO;GXGR;;;AC)", true],
    ["from one inherited ACE", "(A;OICIID;0x1200a9;;;S-1-15-2-1)", true],
    ["has no package grant", "(A;OICI;0x1200a9;;;BU)", false],
    ["does not authorize the directory itself", "(A;OICIIO;GXGR;;;AC)", false],
    ["does not authorize files below it", "(A;;0x1200a9;;;AC)", false],
    ["denies access explicitly", "(D;;FR;;;AC)(A;OICI;0x1200a9;;;AC)", false],
    ["denies access to everyone", "(D;;FR;;;WD)(A;OICI;0x1200a9;;;AC)", false],
  ] as const)("%s", (_description, dacl, readable) => {
    const descriptor = windowsDescriptorFromSddl(`O:SYG:SYD:${dacl}`);
    if (descriptor === undefined) throw new Error("Invalid ACL fixture");
    expect(appContainerDirectoryReadGranted(descriptor)).toBe(readable);
  });
});

// One descriptor in both notations, as Windows Server 2025 printed them (hosted runner, 2026-12-22).
const PRINTED_BY_WINDOWS = [
  [
    "the drive root",
    "O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SYD:AI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;;0x1000a1;;;S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176)",
    "AQAEhBQAAAA0AAAAAAAAAEAAAAABBgAAAAAABVAAAAC1ifs4GYTCy1xsI21XAHduwAJkhwEBAAAAAAAFEgAAAAIArAAGAAAAAAsUAAAAAeABAQAAAAAABQsAAAAAABQABAAAAAEBAAAAAAAFCwAAAAADFAD/AR8AAQEAAAAAAAUSAAAAAAMYAP8BHwABAgAAAAAABSAAAAAgAgAAAAMYAKkAEgABAgAAAAAABSAAAAAhAgAAAAA4AKEAEAABCgAAAAAADwMAAAAAAAEAZSiXcFehGiyGem1jRNAhk6bqsPzdyE1NmNYxFViDuik=",
  ],
  [
    "C:\\Users",
    "O:SYG:SYD:PAI(A;OICIIO;GXGR;;;WD)(A;;0x1200a9;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)(A;;0x100021;;;S-1-15-3-65536-4045685566-1323397456-4055816110-285687253-194181-4019357623-1925838800-191844675)",
    "AQAElBQAAAAgAAAAAAAAACwAAAABAQAAAAAABRIAAAABAQAAAAAABRIAAAACAMQABwAAAAALFAAAAACgAQEAAAAAAAEAAAAAAAAUAKkAEgABAQAAAAAAAQAAAAAAAxQA/wEfAAEBAAAAAAAFEgAAAAADGAD/AR8AAQIAAAAAAAUgAAAAIAIAAAAAGACpABIAAQIAAAAAAAUgAAAAIQIAAAALGAAAAACgAQIAAAAAAAUgAAAAIQIAAAAAOAAhABAAAQoAAAAAAA8DAAAAAAABAD5DJPFQceFOrte+8dU9BxGF9gIAt4eS79D3yXJDUW8L",
  ],
  [
    "a user's own folder",
    "O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-1326781838-1725453237-3268527573-1003)(A;;0x100020;;;S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575)",
    "AQAEkBQAAAAgAAAAAAAAACwAAAABAQAAAAAABRIAAAABAQAAAAAABRIAAAACAJAABAAAAAADFAD/AR8AAQEAAAAAAAUSAAAAAAMYAP8BHwABAgAAAAAABSAAAAAgAgAAAAMkAP8BHwABBQAAAAAABRUAAACOFRVPtVPYZtXF0cLrAwAAAAA4ACAAEAABCgAAAAAADwMAAAAAAAEA8aq1I39WYYxwAadQHotuz0PDZcffDfQcmIaf82+OvQ0=",
  ],
  [
    "an inherited folder",
    "O:S-1-5-21-1326781838-1725453237-3268527573-1003G:S-1-5-21-1326781838-1725453237-3268527573-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-1326781838-1725453237-3268527573-1003)",
    "AQAEgBQAAAAwAAAAAAAAAEwAAAABBQAAAAAABRUAAACOFRVPtVPYZtXF0cLrAwAAAQUAAAAAAAUVAAAAjhUVT7VT2GbVxdHCAQIAAAIAWAADAAAAABMUAP8BHwABAQAAAAAABRIAAAAAExgA/wEfAAECAAAAAAAFIAAAACACAAAAEyQA/wEfAAEFAAAAAAAFFQAAAI4VFU+1U9hm1cXRwusDAAA=",
  ],
  [
    "C:\\Windows",
    "O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464D:PAI(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;SY)(A;;0x1301bf;;;SY)(A;OICIIO;GA;;;BA)(A;;0x1301bf;;;BA)(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;BU)(A;CIIO;GA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)(A;;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)(A;;0x1200a9;;;AC)(A;OICIIO;GXGR;;;AC)(A;;0x1200a9;;;S-1-15-2-2)(A;OICIIO;GXGR;;;S-1-15-2-2)",
    "AQAElBQAAAA0AAAAAAAAAFQAAAABBgAAAAAABVAAAAC1ifs4GYTCy1xsI21XAHduwAJkhwEGAAAAAAAFUAAAALWJ+zgZhMLLXGwjbVcAd27AAmSHAgBUAQ0AAAAACxQAAAAAEAEBAAAAAAADAAAAAAALFAAAAAAQAQEAAAAAAAUSAAAAAAAUAL8BEwABAQAAAAAABRIAAAAACxgAAAAAEAECAAAAAAAFIAAAACACAAAAABgAvwETAAECAAAAAAAFIAAAACACAAAACxgAAAAAoAECAAAAAAAFIAAAACECAAAAABgAqQASAAECAAAAAAAFIAAAACECAAAACigAAAAAEAEGAAAAAAAFUAAAALWJ+zgZhMLLXGwjbVcAd27AAmSHAAAoAP8BHwABBgAAAAAABVAAAAC1ifs4GYTCy1xsI21XAHduwAJkhwAAGACpABIAAQIAAAAAAA8CAAAAAQAAAAALGAAAAACgAQIAAAAAAA8CAAAAAQAAAAAAGACpABIAAQIAAAAAAA8CAAAAAgAAAAALGAAAAACgAQIAAAAAAA8CAAAAAgAAAA==",
  ],
  [
    "C:\\ProgramData",
    "O:SYG:SYD:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)",
    "AQAElBQAAAAgAAAAAAAAACwAAAABAQAAAAAABRIAAAABAQAAAAAABRIAAAACAHgABQAAAAALFAAAAAAQAQEAAAAAAAMAAAAAAAMUAP8BHwABAQAAAAAABRIAAAAAAxgA/wEfAAECAAAAAAAFIAAAACACAAAAAxgAqQASAAECAAAAAAAFIAAAACECAAAAAhgAFgEAAAECAAAAAAAFIAAAACECAAA=",
  ],
] as const;

/** The entries of a self-relative descriptor's DACL, without the padding Windows leaves behind them. */
function entries(descriptor: Uint8Array): string {
  const bytes = Buffer.from(descriptor);
  const dacl = bytes.readUInt32LE(16);
  let end = dacl + 8;
  for (let left = bytes.readUInt16LE(dacl + 4); left > 0; left -= 1) {
    end += bytes.readUInt16LE(end + 2);
  }
  return bytes.subarray(dacl + 8, end).toString("hex");
}

function owner(descriptor: Uint8Array): string {
  const bytes = Buffer.from(descriptor);
  const at = bytes.readUInt32LE(4);
  return bytes.subarray(at, at + 8 + 4 * bytes.readUInt8(at + 1)).toString("hex");
}

function descriptorOf(sddl: string): Uint8Array {
  const read = windowsDescriptorFromSddl(sddl);
  if (read === undefined) throw new Error("outside the grammar");
  return read;
}

/** The one entry of a descriptor, field by field as Windows stores it. */
function firstEntry(ace: string): {
  readonly flags: number;
  mask: number;
  sid: string | undefined;
} {
  const read = descriptorOf(`O:SYD:${ace}`);
  const bytes = Buffer.from(read);
  const at = bytes.readUInt32LE(16) + 8;
  return {
    flags: bytes.readUInt8(at + 1),
    mask: bytes.readUInt32LE(at + 4),
    sid: parseSidBytes(read, at + 8)?.sid,
  };
}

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
    ["an entry for inherited objects exists", "(A;;FR;;ab;WD)", "unsupported-ace"],
    ["rights are longer than Windows prints", "(A;;0x100000000;;;WD)", "outside the grammar"],
    ["a conditional entry comes without its condition", "(XA;;FA;;;WD)", "unsupported-ace"],
    ["an object entry comes without its object", "(OA;;FA;;;WD)", "unsupported-ace"],
    ["an entry has an unknown type", "(ZZ;;FA;;;WD)", "unsupported-ace"],
    ["a plain entry names an object", `(A;;FA;x;;${USER})`, "unsupported-ace"],
    ["a denied entry carries a condition", "(D;;FA;;;WD;x)", "unsupported-ace"],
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

  it.each(PRINTED_BY_WINDOWS)("reads %s exactly as Windows stores it", (_label, sddl, base64) => {
    const read = descriptorOf(sddl);
    const stored = Buffer.from(base64, "base64");
    expect(entries(read)).toBe(entries(stored));
    expect(owner(read)).toBe(owner(stored));
  });

  it("trusts no built-in Administrator or Guest: the text does not say of which computer", () => {
    for (const name of ["LA", "LG"]) {
      expect(owner(descriptorOf(`O:${name}D:(A;;FA;;;SY)`))).toBe("010100000000000000000000");
      expect(verdict(`O:${USER}D:(A;;FA;;;${name})`)).toBe("foreign-write");
    }
  });

  it("keeps every byte of an account's authority, and refuses a list longer than Windows allows", () => {
    const read = descriptorOf("O:S-1-0x010203040506-7D:(A;;FA;;;SY)");
    expect(owner(read)).toBe("010101020304050607000000");
    expect(verdict(`O:${USER}D:${"(A;;FA;;;SY)".repeat(3_277)}`)).toBe("outside the grammar");
    expect(verdict(`O:${USER}D:${"(A;;FA;;;SY)".repeat(3_276)}`)).toBe("owner-private");
  });

  it("reads the drive root and user folders of a stock Windows", () => {
    const installer = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    const root = `O:${installer}G:${installer}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`;
    const users = `O:SYG:SYD:PAI(A;OICI;0x1200a9;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)`;
    const programData = `O:SYG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;GA;;;CO)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)`;
    const ancestor = (sddl: string): string =>
      told(
        evaluateWindowsDirectorySecurityDescriptor(
          descriptorOf(sddl),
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

  // The values are those of the Windows SDK headers (winnt.h, sddl.h).
  it.each([
    ["CC", 0x1],
    ["DC", 0x2],
    ["LC", 0x4],
    ["SW", 0x8],
    ["RP", 0x10],
    ["WP", 0x20],
    ["DT", 0x40],
    ["LO", 0x80],
    ["CR", 0x100],
    ["SD", 0x10000],
    ["RC", 0x20000],
    ["WD", 0x40000],
    ["WO", 0x80000],
    ["GA", 0x10000000],
    ["GX", 0x20000000],
    ["GW", 0x40000000],
    ["GR", 0x80000000],
    ["FA", 0x1f01ff],
    ["FR", 0x120089],
    ["FW", 0x120116],
    ["FX", 0x1200a0],
    ["KA", 0xf003f],
    ["KR", 0x20019],
    ["KW", 0x20006],
    ["KX", 0x20019],
  ])("reads the right %s as %i", (right, mask) => {
    expect(firstEntry(`(A;;${right};;;WD)`).mask).toBe(mask);
  });

  it.each([
    ["OI", 0x1],
    ["CI", 0x2],
    ["NP", 0x4],
    ["IO", 0x8],
    ["ID", 0x10],
  ])("reads the entry flag %s as %i", (flag, value) => {
    expect(firstEntry(`(A;${flag};FA;;;WD)`).flags).toBe(value);
  });

  it.each([
    ["WD", "S-1-1-0"],
    ["CO", "S-1-3-0"],
    ["CG", "S-1-3-1"],
    ["OW", "S-1-3-4"],
    ["NU", "S-1-5-2"],
    ["IU", "S-1-5-4"],
    ["SU", "S-1-5-6"],
    ["AN", "S-1-5-7"],
    ["ED", "S-1-5-9"],
    ["PS", "S-1-5-10"],
    ["AU", "S-1-5-11"],
    ["RC", "S-1-5-12"],
    ["SY", "S-1-5-18"],
    ["LS", "S-1-5-19"],
    ["NS", "S-1-5-20"],
    ["BA", "S-1-5-32-544"],
    ["BU", "S-1-5-32-545"],
    ["BG", "S-1-5-32-546"],
    ["PU", "S-1-5-32-547"],
    ["AC", "S-1-15-2-1"],
    ["DA", "S-1-0-0"],
  ])("reads the account %s as %s", (name, sid) => {
    expect(firstEntry(`(A;;FA;;;${name})`).sid).toBe(sid);
  });

  it("never throws, and no foreign write in any place or notation passes", async () => {
    const foreign = ["WD", "AU", "BU", "DA", "LA", "S-1-5-21-1-2-3-1002", "S-1-15-2-1"];
    const writes = [
      "KA",
      "KW",
      "FA",
      "FW",
      "GA",
      "GW",
      "SD",
      "WD",
      "WO",
      "DC",
      "0x2",
      "0x10000",
      "FRSD",
    ];
    const trusted = [`(A;;FA;;;${USER})`, "(A;ID;FA;;;SY)", "(A;OICI;FA;;;BA)", "(A;;FR;;;WD)"];
    await checkProperty({
      name: "a foreign write in SDDL is refused",
      generate: (random: Random) => {
        const aces = Array.from({ length: random.integer(0, 6) }, () => random.pick(trusted));
        const flags = random.pick(["", "ID", "OICI", "CI", "NP", "OICINP"]);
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
