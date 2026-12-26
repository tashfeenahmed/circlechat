// SPDX-License-Identifier: AGPL-3.0-only
/** Markdown to plain text for one-line previews. */
export function plainMd(s: string): string {
  return (
    s
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/(\*\*|\*|~~|`)(?=\S)([^\n]*?\S)\1/g, "$2")
      // an underscore inside a word is part of the word, as in the message itself: new_year_plan.pdf
      .replace(/(^|[^\p{L}\p{N}_])(__|_)(?=\S)([^\n]*?\S)\2(?![\p{L}\p{N}_])/gu, "$1$3")
      .replace(/^\s*\|?[-:| ]+\|?\s*$/gm, " ")
      .replace(/\|/g, " ")
  );
}
