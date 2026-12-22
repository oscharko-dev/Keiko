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
  const cmd = (last, ...line) => {
    const { status, error, stdout, stderr } = spawnSync("cmd.exe", ["/d", "/c", ...line], { encoding: "utf8", timeout: 10_000, env: { ...process.env, PROMPT: "$G" } });
    const lines = ((stdout ?? "") + "\n" + (stderr ?? "")).split(/\r?\n/u).map((part) => part.trim()).filter(Boolean);
    const end = lines.findIndex((part) => /set ERROR_CODE=1/iu.test(part));
    const said = (end === -1 ? lines : lines.slice(0, end)).slice(-last).join(" # ").replaceAll("\"", "'");
    return (status ?? error?.code) + " " + said.replaceAll(/[A-Za-z]:\\[^\s'#]*/gu, "P").slice(-420);
  };
  const java = process.env.JAVA_HOME;
  const facts = {
    readable: bin !== undefined, listed: listed !== undefined, folder: listed && ask(() => readdirSync(listed).length),
    java: java === undefined ? "not set" : ask(() => readFileSync(join(java, "bin", "java.exe")).length > 0),
    temp: ask(() => { const file = join(process.env.TEMP ?? "", "probe.txt"); writeFileSync(file, "x"); return readFileSync(file, "utf8"); }),
    up: cmd(1, "cd .. & cd"),
  };
  if (listed) {
    const launcher = join(listed, "mvn.cmd");
    facts.typed = cmd(1, "type", launcher);
    facts.plain = cmd(3, launcher, "-v");
    facts.echoed = ask(() => {
      const text = readFileSync(launcher, "utf8").replace("@echo off", "@echo on").replaceAll("%~dp0", listed + "\\");
      writeFileSync("echoed.cmd", text);
      // Both streams into one, so the refusal stands behind the line that caused it.
      return cmd(6, "echoed.cmd -v 2>&1");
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
