// SPDX-License-Identifier: AGPL-3.0-only
// What an agent said in one turn, and which part of it is the answer.
// Engines stream all text the same way: "I'll try the browser instead" looks like the answer. The only
// sign is the tool call after it. That is not enough: the answer can come first, with a small tool call
// (a note to memory, a reminder) and a closing line after it. So a part is left out only when every
// sentence in it is talk about the agent's own next step. In doubt it stays: a note too many does less
// harm than a lost answer. Such talk is only recognised in English.

/** A whole message that only says stop. "Stop by the shop" is not one. */
export const isStopWord = (body: string) => /^(?:please\s+)?(?:stop|cancel|abort)(?:\s+(?:it|that|this|now|please|pls))*[\s.!]*$/i.test(body.trim());

/** Text, and the tools that were called right after it. */
export interface Part {
  text: string;
  tools: string[];
}

// tools that people hear about, or that only tidy up after an answer
const BOOKKEEPING = /^(remember|recall|forget|memory|todo|schedule_|event_|task_|propose_plan|page_comment|handoff|skill_save|agent_|app_connect|chat_attach|chat_post|email_(send|reply))/;
/** Hermes calls other tools through these, so their names say nothing. */
const BRIDGE = /^tool_(search|describe|call)$/;

/** "mcp__editor_circlechat_1a2b__web_search: words" -> "web_search" */
export function toolName(title: string): string {
  const name = title.trim().replace(/^mcp__\w*?circlechat(?:_[0-9a-f]+)?__|^mcp__[^_\s]+(?:_[^_\s]+)*__|^circlechat[_ ]/, "");
  return (/^[A-Za-z][\w-]*/.exec(name)?.[0] ?? "").toLowerCase();
}

const LOOK =
  "check(?! with| in\\b)|checking|double-check|look(?! after| forward)|looking|try|trying|retry|read|reading|open|opening|search|searching|fetch|load|reload|render|rendering|re-render|test|testing|take (?:a|another|one more) (?:look|screenshot)|see|verify|inspect|list|find|run|running|rerun|scan|grep|review|convert|install|examine|explore|figure out|fall back|pull up|browse|query|gather|collect|view|start with|start by|(?:recreate|rebuild|redo|rewrite) (?:it|that|them)";
const MAKE = "create|creating|build|building|write(?! to)|writing|make|making|draw|draft|generate|generating|export|set up";
const MADE = "script|file|html|css|svg|pdf|image|picture|chart|diagram|draft|code|test|poster|document|table|layout|page|version";
const OPENER = "(?:(?:ok(?:ay)?|alright|all right|right|good|great|perfect|hmm|now|next|first|so|then|and|instead|actually|sure)[,:]?\\s+)*";
const NEXT_STEP = new RegExp(
  `^${OPENER}(?:i'll|i will|i am going to|i'm going to|i need to|i should|let me|let's|i'm|i am)\\s+(?:(?:now|just|first|also|quickly|then|try to|go ahead and|have to|need to)\\s+)*(?:(?:${LOOK})\\b|(?:${MAKE})\\b[^.]*\\b(?:${MADE})\\b)`,
  "i",
);
const TROUBLE = new RegExp(
  "\\b(?:library|package|module|dependency|fonts?|renderer|viewport|screenshot|browser|command|script|tool|terminal|shell|sandbox|container|import|syntax|converter|(?:tool|browser|api) call|selector|element|pip|npm|python|pytest|git|unzip|playwright|chromium|puppeteer|weasyprint)\\b.*" +
    "(?:n't (?:installed|available|work|working|there|load|support)|not (?:installed|available|working|supported)|didn't work|doesn't work|missing|unavailable|gone|failed|fails|only shows|stray|unnecessary|timed out|cut off|crashed|blank|error)" +
    // a page that would not open, said on the way to the next try
    "|^(?:(?:the|that|this|both|all|these|those|it)\\s+)?(?:pages?|sites?|links?|urls?)?\\s*(?:(?:returned|gave|threw|came back with|showed?)\\s+(?:me\\s+)?(?:an?\\s+)?(?:\\w+\\s+)?errors?|(?:didn't|won't|wouldn't|doesn't|did not|will not) (?:load|open)|(?:is|are|was|were) blocked)\\b",
  "i",
);
const FILLER = /^(?:ok(?:ay)?|good|great|perfect|nice|alright|right|hmm|got it|that worked|it worked|that didn't work|that works|no luck|looks good)$/i;
/** Words of a promise, a reason, an effect on others or a word to the reader. */
const MATTERS =
  /\b(?:you|yours?|we|our|us|everyone|tomorrow|tonight|later|(?:mon|tues|wednes|thurs|fri|satur|sun)day|every|daily|weekly|monthly|because|since|although|however|but|sorry|warning|careful|important|note that|please|sent|paid|deleted?|removed?|cancel\w*|booked|two|three|four|five|six|seven|eight|nine|ten|dozen|hundred|thousand|million|half)\b/i;
/** Lists, headings, tables, quotes, code blocks, links, mentions, questions, money. */
const FORMATTED = /^\s*(?:[-*+>#|]|\d+[.)]\s)|```|\]\(|https?:|\*\*|(?:^|\s)@\w|[?$€£%]/m;
const MAX_NOTE = 400;
const MIN_ANSWER = 40;

const clean = (s: string) => s.replace(/[\u2018\u2019]/g, "'").trim();
const sentences = (s: string) =>
  s
    .split(/(?<=[.!:\u2026])\s+|[;,]\s+(?=(?:so |and )?(?:i'll|i will|let me|i'm going to)\b)|\n+/i)
    .map((x) => x.replace(/[.!:\u2026]+$/, "").trim())
    .filter(Boolean);

/** Only talk about the agent's own next step, nothing that a person could miss. */
export function isWorkingNote(raw: string): boolean {
  const text = clean(raw);
  if (!text || text.length > MAX_NOTE || FORMATTED.test(text)) return false;
  // `names` of files and commands are fine in such talk
  const plain = text.replace(/`[^`\n]*`/g, "it");
  if (MATTERS.test(plain) || /["\u201c\u201d]/.test(plain)) return false;
  const all = sentences(plain);
  if (all.every((s) => FILLER.test(s))) return true;
  return NEXT_STEP.test(all.at(-1)!) && all.every((s) => FILLER.test(s) || NEXT_STEP.test(s) || TROUBLE.test(s));
}

/** Numbers and paths in a note that the answer doesn't have. */
function saysMore(note: string, answer: string): boolean {
  return (note.replace(/`[^`\n]*`/g, " ").match(/\S*[\d/\\]\S*/g) ?? []).some((x) => !answer.includes(x.replace(/[.,:;!)]+$/, "")));
}

/** The agent gave its whole answer, did one more thing and gave it again: how much of a part comes back, line by line. */
function saidAgain(part: string, later: string): boolean {
  const lines = part.split("\n").map((l) => l.trim()).filter(Boolean);
  const all = lines.join("").length;
  return all >= FULL_ANSWER && lines.filter((l) => later.includes(l)).join("").length >= all * 0.8;
}

/** The agent says what it does next. Any verb: such a part is not lost, people can open it. */
const SAYS_NEXT = new RegExp(`(?:^|[.!:]\\s+|[,;]\\s+(?:so\\s+)?)${OPENER}(?:i'll|i will|let me|i'm going to)\\s`, "im");
const TO_READER = /\b(?:you|yours?|please|sorry|warning|careful|important)\b/i;
const FULL_ANSWER = 200;

/** Some models write the same answer twice in a row, with no step between. People need it once. */
export function sayOnce(text: string): string {
  const parts = text.split(/\n{2,}/);
  for (let size = Math.floor(parts.length / 2); size > 0; size--)
    for (let i = 0; i + 2 * size <= parts.length; i++) {
      const block = parts.slice(i, i + size).join("\n\n").trim();
      if (block.length < MIN_ANSWER || (block.match(/```/g)?.length ?? 0) % 2) continue;
      if (parts.slice(i + size, i + 2 * size).join("\n\n").trim() !== block) continue;
      parts.splice(i + size, size);
      i--;
      size = Math.min(size, Math.floor(parts.length / 2));
    }
  return parts.join("\n\n");
}

const cutInside = (a: string, b: string) => (a.match(/```/g)?.length ?? 0) % 2 === 1 || (/[\w,]$/.test(a) && /^[a-z]/.test(b));

/**
 * The text for the chat, and the working notes that were left out of it. `steps` are parts that report on
 * the work and may also say something new: with a full answer after them they go under it, folded.
 */
export function answerOf(parts: Part[]): { text: string; notes: string[]; steps?: string[] } {
  const said = parts.map((p) => ({ ...p, text: sayOnce(p.text) })).map((p) => ({ ...p, trimmed: p.text.trim() })).filter((p) => p.trimmed);
  const join = (list: typeof said) =>
    list.reduce((out, p) => (!out ? p.text : cutInside(out.trimEnd(), p.trimmed) ? out + p.text : `${out.trimEnd()}\n\n${p.text.trimStart()}`), "").trim();
  const thenWorked = (p: (typeof said)[number], i: number) =>
    i < said.length - 1 && !p.tools.some((t) => BOOKKEEPING.test(t)) && p.tools.some((t) => t && !BRIDGE.test(t)) && !cutInside(p.trimmed, said[i + 1].trimmed);
  const isNote = (p: (typeof said)[number], i: number) => thenWorked(p, i) && isWorkingNote(p.trimmed);
  const isRepeated = (p: (typeof said)[number], i: number) => i < said.length - 1 && saidAgain(p.trimmed, said.at(-1)!.trimmed);
  const isStep = (p: (typeof said)[number], i: number) => {
    const text = clean(p.trimmed);
    return thenWorked(p, i) && !FORMATTED.test(text.replace(/%/g, "")) && !TO_READER.test(text) && SAYS_NEXT.test(text);
  };
  const kept = said.filter((p, i) => !isNote(p, i) && !isRepeated(p, i));
  const text = join(kept);
  const notes = said.filter((p) => !kept.includes(p));
  // "Done." is no answer without what came before it, and a turn that ends in a note has none
  const unsure = notes.length > 0 && (text.length < MIN_ANSWER || isWorkingNote(kept.at(-1)!.trimmed) || notes.some((n) => !saidAgain(n.trimmed, text) && saysMore(n.trimmed, text)));
  const shown = unsure ? said : kept;
  const left = unsure ? [] : notes.map((n) => n.trimmed);
  const steps = shown.filter((p) => isStep(p, said.indexOf(p)));
  const answer = join(shown.filter((p) => !steps.includes(p)));
  if (steps.length && answer.length >= FULL_ANSWER && !isWorkingNote(shown.at(-1)!.trimmed)) return { text: answer, notes: left, steps: steps.map((p) => p.trimmed) };
  return { text: join(shown), notes: left };
}

/**
 * Two things nobody in the chat can use, which models write in spite of the rules: an internal id in
 * brackets, and the folder of a file on the agent's own computer. Code blocks stay as they are.
 */
export function tidyAnswer(text: string): string {
  return text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((s, i) =>
      i % 2 ? s : s.replace(/(?<!\])[ \t]*\((?:(?:page|id|card|task)\s*(?:id)?:?\s*)?`?[a-z]{1,4}_[\w-]{14}`?\)/gi, "").replace(/(?<![\w/:.])\/home\/agent\/(?:[\w.@+-]+\/)*([\w@+-][\w.@+-]*\.\w{1,8})\b(?!\/)/g, "$1"),
    )
    .join("");
}
