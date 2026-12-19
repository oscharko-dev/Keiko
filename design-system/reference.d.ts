interface Window {
  axe: typeof import("axe-core");
  LiftGlyph: { svg(name: string, size: number): string };
  KeikoA11y: {
    MODES: string[];
    measure(pair: { fg: string; bg: string; min: number }): { pass: boolean };
  };
  reference: {
    get<T extends HTMLElement>(selector: string, type: new () => T, parent?: ParentNode): T;
    feedback(
      status: HTMLOutputElement,
      failure: HTMLDivElement,
      text: string,
      tone?: string,
      glyph?: string,
    ): void;
    announce(output: HTMLElement, text: string, tone?: string, glyph?: string): void;
  };
  referenceContrastFailures: string[];
}
