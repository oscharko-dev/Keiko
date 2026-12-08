import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { InputError, readBoundedFile } from "./config.js";
import { localTemplates } from "./local-templates.js";

const CA_BUNDLE_BYTES = 4 * 1024 * 1024;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u;

function unusableBundle(): InputError {
  return new InputError("Provide a readable CA bundle file that holds at least one certificate.");
}

/** Opens the bundle as the transport would, and finds a certificate in it. */
function checkCaBundle(path: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw unusableBundle();
  }
  try {
    if (
      !fstatSync(descriptor).isFile() ||
      !PEM_CERTIFICATE.test(readBoundedFile(descriptor, CA_BUNDLE_BYTES))
    )
      throw unusableBundle();
  } catch {
    throw unusableBundle();
  } finally {
    closeSync(descriptor);
  }
}

function checkTemplateDirectory(directory: string, protect: (text: string) => void): void {
  try {
    localTemplates(directory, protect, () => undefined);
  } catch {
    throw new InputError("Provide a readable template directory for the connector.");
  }
}

/** `--check` opens every local file the connector would open, so a missing one fails before serving. */
export function checkLocalFiles(
  config: { readonly caBundle?: string; readonly templateDirectory?: string },
  protect: (text: string) => void,
): void {
  if (config.caBundle !== undefined) checkCaBundle(config.caBundle);
  if (config.templateDirectory !== undefined)
    checkTemplateDirectory(config.templateDirectory, protect);
}
