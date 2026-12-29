const check = { name: "shell", args: { command: "npm test", timeout: 120_000 } };
const read = { name: "read", args: { path: "sum.cjs" }, marker: "exports.sum" };
const edit = { name: "edit", args: { path: "sum.cjs", oldString: "a - b", newString: "a + b" } };
const create = { name: "write", args: { path: "note.txt", content: "created by choice\n" } };
const red = { ...check, marker: "CHOICE_RED" };
const green = { ...check, marker: "CHOICE_GREEN" };
const hold = { name: "shell", args: { command: "npm run hold", timeout: 120_000 } };

const lookup = {
  name: "keiko_repository_search",
  args: {
    mode: "literal",
    query: "exports.sum",
    caseSensitive: false,
    includeGlobs: [],
    excludeGlobs: [],
    maxResults: 5,
  },
  marker: "sum.cjs",
};
const refusal = { ...check, refused: true };
const commandFile = (call) => ({
  ...call,
  args: { ...call.args, command: call.args.command.replace(/^npm /u, "npm.cmd ") },
});
const commands = (policy) => (policy === "AllSigned" ? commandFile : (call) => call);
export function plan(key, policy = "Undefined", shell = 5) {
  const launch = commands(policy);
  const scope = {
    name: "shell",
    args: {
      command:
        "Write-Output ('WORKBENCH_' + $PSVersionTable.PSVersion.Major + '_' + (Get-ExecutionPolicy -Scope MachinePolicy) + '_' + (Get-ExecutionPolicy -Scope Process) + '_' + (Get-ExecutionPolicy))",
    },
    marker:
      "WORKBENCH_" +
      shell +
      "_" +
      policy +
      "_RemoteSigned_" +
      (policy === "Undefined" ? "RemoteSigned" : policy),
  };
  const plans = {
    repair: [
      read,
      ...(process.platform === "win32" ? [lookup] : []),
      create,
      ...(policy === "AllSigned" ? [refusal] : []),
      launch(red),
      edit,
      launch(green),
    ],
    interrupt: [launch(hold)],
    again: [launch(green)],
    policy: [scope],
    history: [{ ...read, marker: "a + b" }],
  };
  if (!Object.hasOwn(plans, key)) throw new Error("unknown task");
  return {
    text: "Run the synthetic Windows project exercise " + key + " using only its supplied fixture.",
    calls: plans[key],
  };
}

function requireScriptRefusal(body, result) {
  const output = JSON.stringify(result.content);
  if (
    !/npm[.]ps1/iu.test(output) ||
    !/PSSecurityException|UnauthorizedAccess|not digitally signed/iu.test(output)
  )
    throw new Error("script refusal missing");
  const instructions = body.messages
    .filter((message) => ["system", "developer"].includes(message.role))
    .map((message) => JSON.stringify(message.content))
    .join(" ");
  if (!instructions.includes("npm.cmd") || !instructions.includes("npx.cmd"))
    throw new Error("missing Windows instruction");
}

function names(body) {
  return new Set((body.tools ?? []).map((tool) => tool.function.name));
}
function transcript(body, current) {
  const start = body.messages.findLastIndex(
    (message) => message.role === "user" && JSON.stringify(message.content).includes(current.text),
  );
  if (start < 0) return undefined;
  return body.messages.slice(start + 1).filter((message) => message.role === "tool");
}
export function reply(body, current) {
  const results = transcript(body, current);
  if (!results) return undefined;
  for (const [index, result] of results.entries()) {
    const call = current.calls[index];
    if (!call || result.tool_call_id !== "call-choice-" + index) throw new Error("tool-order");
    if (call.refused) requireScriptRefusal(body, result);
    if (call.marker && !JSON.stringify(result.content).includes(call.marker))
      throw new Error("tool-result");
  }
  const step = current.calls[results.length];
  if (!step) return undefined;
  if (!names(body).has(step.name)) throw new Error("tool-absent");
  return { ...step, id: "call-choice-" + results.length, arguments: JSON.stringify(step.args) };
}

// The twin shares the installed server's activation probes and title requests. Only a
// provider request for this turn with a native catalog can advance its tool script.
export function scriptedModel(policy, shell) {
  let active;
  function nextTool(body) {
    if (!active || !Array.isArray(body.tools) || !transcript(body, active)) return undefined;
    try {
      const offered = names(body);
      active.catalog = [...offered].sort();
      const guidance = JSON.stringify(
        body.messages.filter((msg) => ["system", "developer"].includes(msg.role)),
      );
      active.instructed = guidance.includes("npm.cmd") && guidance.includes("npx.cmd");
      active.shell.push(offered.has("shell") || offered.has("bash"));
      const response = reply(body, active);
      active.completed = transcript(body, active).length;
      if (!response) active.finished = true;
      return response;
    } catch (error) {
      active.failed = error;
      return undefined;
    }
  }
  function begin(key) {
    // SECURITY-SHELL-OK: the shell-tool offers seen by the scripted model, not a spawn option.
    active = { ...plan(key, policy, shell), completed: 0, finished: false, shell: [] };
    return active;
  }
  return { begin, nextTool };
}
