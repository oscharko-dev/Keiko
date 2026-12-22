// Turns the owner and DACL text of a Windows security descriptor (SDDL) into the self-relative binary
// form `windows-security-descriptor.ts` judges. PowerShell under script rules can print the text but
// not the bytes (ADR-0182 D8); the policy stays in one place because the text becomes the same input.
//
// Nothing here is a verdict, and nothing is guessed: text outside the grammar below gives `undefined`,
// which the caller refuses. Two things become something the policy never trusts: an abbreviated account
// name without a fixed SID in the list below becomes the null SID, and any entry other than a plain
// allow or deny becomes an entry type the policy does not know. The module is pure.

const NULL_SID = "S-1-0-0";

// The abbreviations Keiko translates: each has one fixed SID. Any other two-letter name, most of them
// relative to a domain or computer, becomes the null SID.
const SID_ALIASES: ReadonlyMap<string, string> = new Map([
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
]);

const RIGHTS: ReadonlyMap<string, number> = new Map([
  ["CC", 0x00000001],
  ["DC", 0x00000002],
  ["LC", 0x00000004],
  ["SW", 0x00000008],
  ["RP", 0x00000010],
  ["WP", 0x00000020],
  ["DT", 0x00000040],
  ["LO", 0x00000080],
  ["CR", 0x00000100],
  ["SD", 0x00010000],
  ["RC", 0x00020000],
  ["WD", 0x00040000],
  ["WO", 0x00080000],
  ["GA", 0x10000000],
  ["GX", 0x20000000],
  ["GW", 0x40000000],
  ["GR", 0x80000000],
  ["FA", 0x001f01ff],
  ["FR", 0x00120089],
  ["FW", 0x00120116],
  ["FX", 0x001200a0],
  // Windows prints these names for the same bits whatever the object is.
  ["KA", 0x000f003f],
  ["KR", 0x00020019],
  ["KW", 0x00020006],
  ["KX", 0x00020019],
]);

const ACE_FLAGS: ReadonlyMap<string, number> = new Map([
  ["OI", 0x01],
  ["CI", 0x02],
  ["NP", 0x04],
  ["IO", 0x08],
  ["ID", 0x10],
]);

const ALLOWED = 0x00;
const DENIED = 0x01;
// No Windows entry type; the policy refuses it as unsupported.
const UNSUPPORTED = 0xff;

const HEADER_LENGTH = 20;
const MAX_ACL_LENGTH = 0xffff;
const SELF_RELATIVE = 0x8000;
const DACL_PRESENT = 0x0004;

const SID_TEXT = String.raw`S-1-(?:\d{1,10}|0x[0-9A-Fa-f]{12})(?:-\d{1,10}){1,15}|[A-Z]{2}`;
const ACCOUNT = new RegExp(`^(?:${SID_TEXT})$`, "u");
// The names of this computer's built-in Administrator and Guest, and how such an account's SID ends.
const BUILT_IN_ACCOUNTS = [
  ["LA", "-500"],
  ["LG", "-501"],
] as const;
const DESCRIPTOR = new RegExp(
  `^O:(${SID_TEXT})(?:G:(?:${SID_TEXT}))?(?:D:([A-Z_]*)((?:\\([^()]*\\))*))?$`,
  "u",
);

function sidBytes(text: string): readonly number[] | undefined {
  const sid = text.startsWith("S-") ? text : (SID_ALIASES.get(text) ?? NULL_SID);
  const [authority, ...parts] = sid.slice("S-1-".length).split("-").map(Number);
  if (authority === undefined || parts.some((part) => part > 0xffffffff)) return undefined;
  const bytes = new Uint8Array(8 + 4 * parts.length);
  const view = new DataView(bytes.buffer);
  bytes.set([1, parts.length]);
  view.setUint16(2, Math.floor(authority / 0x1_0000_0000));
  view.setUint32(4, authority % 0x1_0000_0000);
  parts.forEach((part, index) => {
    view.setUint32(8 + 4 * index, part, true);
  });
  return [...bytes];
}

/** The union of two-letter names in `text`, or `undefined` when one of them is unknown. */
function named(text: string, names: ReadonlyMap<string, number>): number | undefined {
  if (text.length % 2 !== 0) return undefined;
  let value = 0;
  for (let index = 0; index < text.length; index += 2) {
    const bit = names.get(text.slice(index, index + 2));
    if (bit === undefined) return undefined;
    value = (value | bit) >>> 0;
  }
  return value;
}

function accessMask(text: string): number | undefined {
  if (/^0x[0-9A-Fa-f]{1,8}$/u.test(text)) return Number(text);
  return text === "" ? undefined : named(text, RIGHTS);
}

function aceType(type: string, rest: readonly string[]): number {
  if (rest.some((field) => field !== "")) return UNSUPPORTED;
  if (type === "A") return ALLOWED;
  return type === "D" ? DENIED : UNSUPPORTED;
}

function accountBytes(text: string): readonly number[] | undefined {
  return ACCOUNT.test(text) ? sidBytes(text) : undefined;
}

// type;flags;rights;object;inherited object;account[;condition]
function aceBytes(text: string): readonly number[] | undefined {
  const [
    type = "",
    flagText = "",
    rights = "",
    object = "",
    inherited = "",
    account = "",
    ...rest
  ] = text.split(";");
  const flags = named(flagText, ACE_FLAGS);
  const mask = accessMask(rights);
  const sid = accountBytes(account);
  if (flags === undefined || mask === undefined || sid === undefined) return undefined;
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  header.set([aceType(type, [object, inherited, ...rest]), flags]);
  view.setUint16(2, header.length + sid.length, true);
  view.setUint32(4, mask, true);
  return [...header, ...sid];
}

function aclBytes(aceText: string): readonly number[] | undefined {
  const aces: number[] = [];
  const entries = aceText === "" ? [] : aceText.slice(1, -1).split(")(");
  for (const entry of entries) {
    const ace = aceBytes(entry);
    if (ace === undefined) return undefined;
    aces.push(...ace);
  }
  const header = new Uint8Array(8);
  if (header.length + aces.length > MAX_ACL_LENGTH) return undefined;
  const view = new DataView(header.buffer);
  header[0] = 2;
  view.setUint16(2, header.length + aces.length, true);
  view.setUint16(4, entries.length, true);
  return [...header, ...aces];
}

function descriptorBytes(owner: readonly number[], dacl: readonly number[] | null): Uint8Array {
  const header = new Uint8Array(HEADER_LENGTH);
  const view = new DataView(header.buffer);
  header[0] = 1;
  view.setUint16(2, SELF_RELATIVE | (dacl === null ? 0 : DACL_PRESENT), true);
  view.setUint32(4, HEADER_LENGTH, true);
  if (dacl !== null) view.setUint32(16, HEADER_LENGTH + owner.length, true);
  return new Uint8Array([...header, ...owner, ...(dacl ?? [])]);
}

/**
 * The text names a built-in account that may be the user, or the same account of another computer or
 * domain. Which one it is cannot be told from the text.
 */
function mayNameTheUser(sddl: string, userSid: string): boolean {
  return BUILT_IN_ACCOUNTS.some(
    ([name, ending]) =>
      userSid.endsWith(ending) && (sddl.startsWith(`O:${name}`) || sddl.includes(`;${name})`)),
  );
}

/**
 * The self-relative descriptor of `sddl` with its owner and DACL, `undefined` for text outside the
 * grammar, or `ambiguous-account` for text that leaves open whether it names the user. A missing DACL,
 * and the one Windows prints as `NO_ACCESS_CONTROL`, stay a NULL DACL.
 */
export function windowsDescriptorFromSddl(
  sddl: string,
  userSid: string,
): Uint8Array | "ambiguous-account" | undefined {
  const [, ownerText, daclFlags, aces = ""] = DESCRIPTOR.exec(sddl) ?? [];
  const owner = ownerText === undefined ? undefined : sidBytes(ownerText);
  if (owner === undefined) return undefined;
  if (mayNameTheUser(sddl, userSid)) return "ambiguous-account";
  return withDacl(owner, daclFlags, aces);
}

function withDacl(
  owner: readonly number[],
  daclFlags: string | undefined,
  aces: string,
): Uint8Array | undefined {
  if (daclFlags === undefined || daclFlags.endsWith("NO_ACCESS_CONTROL")) {
    return aces === "" ? descriptorBytes(owner, null) : undefined;
  }
  // P (protected), AR and AI only describe inheritance and change no entry.
  if (!/^P?(?:AR)?(?:AI)?$/u.test(daclFlags)) return undefined;
  const dacl = aclBytes(aces);
  return dacl === undefined ? undefined : descriptorBytes(owner, dacl);
}
