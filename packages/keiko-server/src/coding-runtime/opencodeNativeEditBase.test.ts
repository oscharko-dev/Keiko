import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { producedEditAsk, type ProducedEditAsk } from "../test-support/native-edit-producer.js";
import {
  nativeEditFilesChanged,
  parseNativeEditBase,
  verifyNativeEditArrival,
  type OpenCodeNativeEditDigests,
} from "./opencodeNativeEditBase.js";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const LONG = Array.from({ length: 40 }, (_, index) => `line ${String(index)}`).join("\n");

let root = "";
let records: ServerDiagnosticRecord[] = [];
const log = {
  diagnostics: {
    record: (record: ServerDiagnosticRecord): void => {
      records.push(record);
    },
  },
  correlationId: RUN_ID,
};

const write = (file: string, text: string): void => {
  writeFileSync(join(root, file), text);
};

async function digestsOf(ask: ProducedEditAsk): Promise<OpenCodeNativeEditDigests> {
  const arrival = await verifyNativeEditArrival(ask, root, log);
  if (!arrival.ok) throw new TypeError(`refused: ${arrival.reason}`);
  return arrival.digests;
}

beforeEach(() => {
  records = [];
  root = mkdtempSync(join(tmpdir(), "keiko-edit-base-"));
  write("a.ts", "one\ntwo\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("parseNativeEditBase", () => {
  it("reads digests, a missing file and an unreadable one", () => {
    const entries = [
      { file: "a", digest: "0".repeat(64) },
      { file: "b", digest: "absent" },
      { file: "c", digest: null },
    ];
    expect(parseNativeEditBase(entries)).toEqual(entries);
    expect(parseNativeEditBase(null)).toBeUndefined();
    expect(parseNativeEditBase(undefined)).toBeUndefined();
  });

  it.each([
    ["not a list", {}],
    ["a null entry", [null]],
    ["another digest", [{ file: "a", digest: "abc" }]],
    ["a digest that is no text", [{ file: "a", digest: 1 }]],
    ["no name", [{ digest: "absent" }]],
    ["a name beyond the bound", [{ file: "a".repeat(2_049), digest: "absent" }]],
    ["too many", Array.from({ length: 257 }, () => ({ file: "a", digest: "absent" }))],
  ])("refuses %s", (_name, value) => {
    expect(parseNativeEditBase(value)).toBeNull();
  });
});

describe("an edit ask that arrives", () => {
  it.each([
    ["an edit", [{ file: "a.ts", after: "one\nTWO\n" }]],
    ["a new file", [{ file: "new/b.ts", after: "b\n" }]],
    ["a new empty file", [{ file: "b.ts", after: "" }]],
    ["a deleted file", [{ file: "a.ts", after: undefined }]],
    ["a moved file", [{ file: "b.ts", from: "a.ts", after: "one\n2\n" }]],
    ["a file without a final line break", [{ file: "a.ts", after: "one" }]],
    [
      "two files",
      [
        { file: "a.ts", after: "" },
        { file: "b.ts", after: "x" },
      ],
    ],
  ])("is accepted for %s", async (_name, edits) => {
    const ask = producedEditAsk(root, edits);
    expect(await verifyNativeEditArrival(ask, root, log)).toMatchObject({ ok: true });
    expect(records).toEqual([]);
  });

  it("reads a file with a byte order mark and Windows line endings as the producer does", async () => {
    write("w.ts", "\uFEFFone\r\ntwo\r\n");
    const ask = producedEditAsk(root, [{ file: "w.ts", after: "one\r\n2\r\n" }]);
    expect(await verifyNativeEditArrival(ask, root, log)).toMatchObject({ ok: true });
  });

  it("accepts absolute names", async () => {
    const ask = producedEditAsk(root, [{ file: join(root, "a.ts"), after: "x\n" }]);
    expect(await verifyNativeEditArrival(ask, root, log)).toMatchObject({ ok: true });
  });

  it("is refused when the file changed since the producer read it, also far from the shown lines", async () => {
    write("a.ts", LONG);
    const ask = producedEditAsk(root, [{ file: "a.ts", after: LONG.replace("line 3\n", "x\n") }]);
    write("a.ts", LONG.replace("line 39", "typed by the person while the run was paused"));
    expect(await verifyNativeEditArrival(ask, root, log)).toEqual({ ok: false, reason: "changed" });
  });

  it.each([
    ["no digests", undefined],
    ["a digest for another file only", [{ file: "b.ts", digest: "absent" }]],
    ["a file the plugin could not read", [{ file: "a.ts", digest: null }]],
  ])("is refused with %s", async (_name, base) => {
    const ask = { ...producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]), base };
    expect(await verifyNativeEditArrival(ask, root, log)).toEqual({ ok: false, reason: "changed" });
  });

  it("is refused when a new or a moved file would replace an existing one", async () => {
    write("b.ts", "the person's own file\n");
    const added = producedEditAsk(root, [{ file: "b.ts", after: "new\n" }]);
    const claimed = {
      ...added,
      changes: [{ file: "b.ts", status: "added" as const, patch: "@@ -0,0 +1,1 @@\n+new\n" }],
    };
    expect(await verifyNativeEditArrival(claimed, root, log)).toEqual({
      ok: false,
      reason: "occupied",
    });
    const moved = producedEditAsk(root, [{ file: "b.ts", from: "a.ts", after: "one\n" }]);
    expect(await verifyNativeEditArrival(moved, root, log)).toEqual({
      ok: false,
      reason: "occupied",
    });
  });

  it("is refused when the shown old lines are not the lines of the file", async () => {
    write("a.ts", "  one\n  two\n");
    const ask = producedEditAsk(root, [{ file: "a.ts", after: "  one\n  2\n" }]);
    // The patch tool removes the common indentation from the text it hands over.
    const dedented = ask.changes.map((change) => ({
      ...change,
      patch: change.patch.replaceAll(/^([-+ ]) {2}/gmu, "$1"),
    }));
    expect(await verifyNativeEditArrival({ ...ask, changes: dedented }, root, log)).toEqual({
      ok: false,
      reason: "unfaithful",
    });
  });

  it.each([
    ["in another encoding", Buffer.from("gr\u00f6\u00dfe\n", "latin1")],
    ["with zero bytes in a wrong place", Buffer.from([0x61, 0xff, 0xfe, 0x0a])],
  ])(
    "is refused for a file %s, whose lines would be shown and written wrong",
    async (_n, bytes) => {
      writeFileSync(join(root, "a.ts"), bytes);
      const ask = producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]);
      expect(await verifyNativeEditArrival(ask, root, log)).toEqual({
        ok: false,
        reason: "unreadable",
      });
    },
  );

  it("is refused when its file is too large to be compared", async () => {
    const size = 64 * 1024 * 1024 + 1;
    const ask = producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]);
    truncateSync(join(root, "a.ts"), size);
    const zeros = Buffer.alloc(size);
    zeros.write("one\ntwo\n");
    const digest = createHash("sha256").update(zeros).digest("hex");
    expect(
      await verifyNativeEditArrival({ ...ask, base: [{ file: "a.ts", digest }] }, root, log),
    ).toEqual({ ok: false, reason: "unreadable" });
  });

  it("is refused when the producer says that its lines lost their indentation", async () => {
    const ask = producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]);
    const changes = ask.changes.map((change) => ({ ...change, reindented: true as const }));
    expect(await verifyNativeEditArrival({ ...ask, changes }, root, log)).toEqual({
      ok: false,
      reason: "reindented",
    });
  });

  it("knows a byte order mark only where a line shows it or the file already has it", async () => {
    write("marked.ts", "\uFEFFone\n");
    const arrive = async (file: string, after: string): Promise<unknown> => {
      const ask = producedEditAsk(root, [{ file, after }]);
      const changes = ask.changes.map((change) => ({ ...change, byteOrderMark: true as const }));
      return await verifyNativeEditArrival({ ...ask, changes }, root, log);
    };
    const refused = { ok: false, reason: "byte-order-mark" };
    expect(await arrive("a.ts", "x\n")).toEqual(refused);
    expect(await arrive("empty.ts", "")).toEqual(refused);
    expect(await arrive("marked.ts", "x\n")).toMatchObject({ ok: true });
    expect(await arrive("new.ts", "x\n")).toMatchObject({ ok: true });
  });

  it("is refused when any hunk, also a later one or an unchanged line, is not in the file", async () => {
    write("a.ts", `${LONG}\n`);
    const ask = (patch: string): ProducedEditAsk => {
      const whole = producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]);
      return { ...whole, changes: [{ file: "a.ts", status: "modified", patch }] };
    };
    const first = "@@ -1,2 +1,2 @@\n line 0\n-line 1\n+x\n";
    const second = "@@ -10,2 +10,2 @@\n line 9\n-line 10\n+x\n";
    expect(await verifyNativeEditArrival(ask(first + second), root, log)).toMatchObject({
      ok: true,
    });
    for (const wrong of [
      first + second.replace("-line 10", "-line 11"),
      first + second.replace(" line 9", " line 8"),
      first + second.replace("@@ -10,", "@@ -11,"),
    ])
      expect(await verifyNativeEditArrival(ask(wrong), root, log)).toEqual({
        ok: false,
        reason: "unfaithful",
      });
  });

  it("is refused when it names a file whose change it does not show, or the other way round", async () => {
    const ask = producedEditAsk(root, [{ file: "a.ts", after: "x\n" }]);
    for (const resources of [["a.ts", "b.ts"], ["b.ts"]])
      expect(await verifyNativeEditArrival({ ...ask, resources }, root, log)).toEqual({
        ok: false,
        reason: "unfaithful",
      });
  });

  it("is refused when a new file claims old lines or a change claims a file that is gone", async () => {
    const claims = (file: string, status: "added" | "modified"): ProducedEditAsk => ({
      resources: [file],
      changes: [{ file, status, patch: "@@ -1,1 +1,1 @@\n-one\n+two\n" }],
      patchBytes: 0,
      base: [{ file, digest: "absent" }],
    });
    expect(await verifyNativeEditArrival(claims("b.ts", "added"), root, log)).toMatchObject({
      reason: "unfaithful",
    });
    expect(await verifyNativeEditArrival(claims("b.ts", "modified"), root, log)).toMatchObject({
      reason: "changed",
    });
  });

  it("watches nothing for an action that carries no change", async () => {
    const arrival = await verifyNativeEditArrival({ resources: ["a.ts"] }, root, log);
    expect(arrival).toEqual({ ok: true, digests: new Map() });
  });

  it("records a file it cannot read, without naming it", async () => {
    mkdirSync(join(root, "dir"));
    const digests = new Map([[join(root, "dir"), "0".repeat(64)]]);
    expect(await nativeEditFilesChanged(digests, log)).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: RUN_ID,
      operation: "coding-runtime.tool-bridge",
      source: "opencode-native-edit-base.content",
      message: "native-edit-base-unreadable",
    });
    expect(JSON.stringify(records)).not.toContain(root);
  });
});

describe("the files of an accepted ask while the question is open", () => {
  const ask = (): ProducedEditAsk =>
    producedEditAsk(root, [
      { file: "a.ts", after: "x\n" },
      { file: "sub/b.ts", after: "b\n" },
    ]);

  it("hold while nothing is written", async () => {
    expect(await nativeEditFilesChanged(await digestsOf(ask()), log)).toBe(false);
  });

  it.each<[string, () => void]>([
    [
      "an edited file",
      (): void => {
        write("a.ts", "one\ntwo\n\n");
      },
    ],
    [
      "a removed file",
      (): void => {
        unlinkSync(join(root, "a.ts"));
      },
    ],
    [
      "a file that appeared",
      (): void => {
        mkdirSync(join(root, "sub"));
        write("sub/b.ts", "");
      },
    ],
  ])("do not hold after %s", async (_name, act) => {
    const digests = await digestsOf(ask());
    act();
    expect(await nativeEditFilesChanged(digests, log)).toBe(true);
  });
});
