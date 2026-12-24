// Tests narrow each executable lab entry to the proof function under test.
declare module "*/scripts/testing/release-lab/chat/retention.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/chat/session.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/desktop/custody.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/desktop/installed-desktop.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/files/active-responses.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/files/source-limit.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/folders/index.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/models/transport.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/publication/integration.mjs" {
  export {};
}

declare module "*/scripts/testing/release-lab/publication/registry.mjs" {
  export function publisherResult(cwd: string, input: object): Promise<unknown>;
  export function plumbing(): Promise<void>;
}

declare module "*/scripts/testing/release-lab/qualify.mjs" {
  export function main(args: string[]): Promise<number>;
}

declare module "*/scripts/testing/release-lab/vectors/verify.mjs" {
  export function main(args: string[]): Promise<void>;
}

declare module "*/scripts/testing/release-lab/workbench/actions.mjs" {
  export {};
}
