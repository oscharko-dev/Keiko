// How the release lab runs npm and npx. On Windows both are .cmd files, which only run through
// cmd.exe, and Node joins a shell command's arguments with spaces without quoting them. Every
// argument is therefore quoted for cmd.exe, and a value whose characters a quoted cmd.exe argument
// cannot carry literally is refused before any command runs (#4857).

const CMD_UNQUOTABLE = /["%!^\r\n\0]/u;

/** Throws when `value` cannot be passed to cmd.exe as one literal quoted argument. */
export function assertCmdQuotable(value, what) {
  if (CMD_UNQUOTABLE.test(value)) {
    throw new Error(`${what} must not contain " % ! ^ a NUL or a line break`);
  }
  return value;
}

/** The spawn arguments and options that run `command` with `args` literally on every OS. */
export function hostCommand(command, args, platform = process.platform) {
  if (platform !== "win32") return { command, args, shell: false };
  // SECURITY-SHELL-OK: npm and npx are .cmd files on Windows; every argument is quoted below.
  const quote = (value) => `"${assertCmdQuotable(value, "a command argument")}"`;
  return { command, args: args.map(quote), shell: true };
}
