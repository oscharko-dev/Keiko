// TEMPORARY (#4931): asks inside Keiko's own test sandbox which step of Maven's launcher Windows
// refuses, because the refusal carries no name. Removed once the answer is known.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PROBE = String.raw`import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
test("what the sandbox lets Maven do", () => {
  const ask = (work) => { try { return String(work()); } catch (error) { return error.code ?? error.name; } };
  const places = (process.env.PATH ?? "").split(delimiter);
  const bin = places.find((place) => ask(() => readFileSync(join(place, "mvn.cmd")).length > 0) === "true");
  const listed = places.find((place) => /maven/iu.test(place));
  const cmd = (...line) => {
    const { status, error, stdout, stderr } = spawnSync("cmd.exe", ["/d", "/c", ...line], { encoding: "utf8", timeout: 20_000 });
    const text = ((stdout ?? "") + (stderr ?? "")).split(/\r?\n/u).map((part) => part.trim()).filter(Boolean).slice(-4).join(" # ");
    return (status ?? error?.code) + " " + text.replaceAll(/[A-Za-z]:\\[^\s"#]*/gu, "P").slice(0, 260);
  };
  const facts = {
    places: places.length, listed: listed !== undefined, readable: bin !== undefined, java: process.env.JAVA_HOME !== undefined,
    folder: listed && ask(() => readdirSync(listed).length), up: cmd("cd .. & cd"),
  };
  if (listed) {
    facts.plain = cmd(join(listed, "mvn.cmd"), "-v");
    facts.echoed = ask(() => {
      const text = readFileSync(join(listed, "mvn.cmd"), "utf8").replace("@echo off", "@echo on").replaceAll("%~dp0", listed + "\\");
      writeFileSync("echoed.cmd", text);
      return cmd("echoed.cmd", "-v");
    });
  }
  throw new Error("MAVENFACTS " + JSON.stringify(facts));
});
`;

export function addMavenProbeProject(root) {
  const manifest = { name: "maven-probe", version: "1.0.0", private: true, type: "module" };
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ ...manifest, scripts: { test: "node --test" } }, null, 2)}\n`,
  );
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test", "probe.test.js"), PROBE);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("add", ".");
  const person = ["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"];
  git(...person, "commit", "-m", "Ask the sandbox");
}
