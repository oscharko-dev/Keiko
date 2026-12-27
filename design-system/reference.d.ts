interface ContrastPair {
  fg: string;
  bg: string;
  base?: string;
  min: number;
}
interface ContrastResult {
  ratios: Record<string, number>;
  min: number;
  pass: boolean;
  aaa: boolean;
  unresolved: boolean;
}
interface ReferenceSelectElement extends HTMLElement {
  value: string;
  readonly selectedLabel: string;
}
interface Window {
  ReferenceSelect: new () => ReferenceSelectElement;
  paletteWrites: number;
  axe: typeof import("axe-core");
  LiftGlyph: { render(root?: ParentNode): void; svg(name: string, size: number): string };
  KeikoA11y: {
    MODES: string[];
    measure(pair: ContrastPair): ContrastResult;
    measureBatch(pairs: ContrastPair[]): ContrastResult[];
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
