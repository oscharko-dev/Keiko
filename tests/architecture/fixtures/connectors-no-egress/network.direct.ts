// The checker must reject the gateway, built-in HTTP modules, and direct fetch calls.
import "node:http";
import "@oscharko-dev/keiko-model-gateway/internal/http";

export function probe(target: URL): void {
  void fetch(target);
  void globalThis.fetch(target);
}

export function bracketProbe(target: URL): void {
  void globalThis["fetch"](target);
}
