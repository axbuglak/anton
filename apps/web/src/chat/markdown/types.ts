/** Inline content. A `link` href has already passed `toSafeHref`. */
export type Inline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "strong"; readonly children: readonly Inline[] }
  | { readonly type: "em"; readonly children: readonly Inline[] }
  | { readonly type: "link"; readonly href: string; readonly children: readonly Inline[] }
  | { readonly type: "br" };

export type Block =
  | { readonly type: "paragraph"; readonly children: readonly Inline[] }
  | {
      readonly type: "heading";
      readonly level: 3 | 4 | 5 | 6;
      readonly children: readonly Inline[];
    }
  | { readonly type: "code"; readonly language: string | null; readonly text: string }
  | { readonly type: "blockquote"; readonly children: readonly Block[] }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      /** First number of an ordered list. 1 for an unordered one. */
      readonly start: number;
      readonly items: readonly (readonly Block[])[];
    }
  | { readonly type: "hr" }
  /** Fallback for input over a limit: shown as preformatted text, never parsed. */
  | { readonly type: "plain"; readonly text: string };
