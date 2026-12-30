import { readInstrumentRegister } from "../../../check-instrument-register.mjs";
import { repo } from "./installed.mjs";

export function registrationProblems() {
  return readInstrumentRegister(repo).problems;
}
