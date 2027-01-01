export function flagValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}
