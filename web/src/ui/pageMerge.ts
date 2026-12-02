// SPDX-License-Identifier: AGPL-3.0-only
// Block-level three-way merge for Markdown pages when concurrent edits touch different blocks.

/**
 * Normalize Markdown for semantic no-change comparison so formatting-only shifts
 * (table column padding, trailing spaces, extra blank lines, bullet marker choice)
 * do not trigger spurious saves or versions.
 */
export function normalizeMarkdownForCompare(md: string): string {
  const lines = String(md ?? "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar) {
      out.push(line);
      const closeRe = fenceChar === "`" ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
      const cm = closeRe.exec(line);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      out.push(line.trimEnd());
      continue;
    }

    // Normalize GFM table rows by trimming cell padding and canonicalizing alignment dividers
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line
        .trim()
        .slice(1, -1)
        .split("|")
        .map((c) => {
          const t = c.trim();
          if (/^:?-+:?$/.test(t)) {
            const left = t.startsWith(":");
            const right = t.endsWith(":");
            return `${left ? ":" : ""}---${right ? ":" : ""}`;
          }
          return t;
        });
      out.push(`| ${cells.join(" | ")} |`);
      continue;
    }

    // Preserve hard-break two trailing spaces; otherwise trim trailing whitespace
    if (/  $/.test(line) && line.trim().length > 0) {
      out.push(line.replace(/ +$/, "  "));
    } else {
      out.push(line.trimEnd());
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function isMarkdownSemanticallyEqual(a: string, b: string): boolean {
  return normalizeMarkdownForCompare(a) === normalizeMarkdownForCompare(b);
}

/** Split Markdown into top-level logical blocks without splitting inside fenced code blocks. */
export function splitMarkdownBlocks(md: string): string[] {
  const text = String(md ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let cur: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  const flush = () => {
    while (cur.length && !cur[0].trim()) cur.shift();
    while (cur.length && !cur[cur.length - 1].trim()) cur.pop();
    if (cur.length) blocks.push(cur.join("\n"));
    cur = [];
  };

  for (const line of lines) {
    if (fenceChar) {
      cur.push(line);
      const closeRe = fenceChar === "`" ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
      const cm = closeRe.exec(line);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
        flush();
      }
      continue;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      cur.push(line);
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    if (/^ {0,3}#{1,6}\s+\S/.test(line)) {
      flush();
      blocks.push(line.trimEnd());
      continue;
    }

    cur.push(line);
  }

  flush();
  return blocks;
}

interface Hunk {
  /** Inclusive start index in base. */
  start: number;
  /** Exclusive end index in base. */
  end: number;
  /** Replacement blocks. */
  rep: string[];
}

/** Compute minimal block-level edit hunks from `base` to `target` via LCS. */
function diffBlocks(base: string[], target: string[]): Hunk[] {
  const n = base.length;
  const m = target.length;
  // Bail out gracefully on huge pathological docs
  if (n * m > 250_000) {
    return arraysEqual(base, target) ? [] : [{ start: 0, end: n, rep: target }];
  }

  // dp[i][j] = LCS length of base[i..] and target[j..]
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (base[i] === target[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === target[j]) {
      i++;
      j++;
      continue;
    }
    const startI = i;
    const rep: string[] = [];
    while (i < n || j < m) {
      if (i < n && j < m && base[i] === target[j]) break;
      if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        i++;
      } else {
        rep.push(target[j]);
        j++;
      }
    }
    hunks.push({ start: startI, end: i, rep });
  }
  return hunks;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunksConflict(a: Hunk, b: Hunk): boolean {
  // Exact same edit on both sides is compatible, not a conflict.
  if (a.start === b.start && a.end === b.end && arraysEqual(a.rep, b.rep)) return false;
  const aIns = a.start === a.end;
  const bIns = b.start === b.end;
  if (aIns && bIns) return a.start === b.start;
  if (aIns) return a.start > b.start && a.start < b.end;
  if (bIns) return b.start > a.start && b.start < a.end;
  return Math.max(a.start, b.start) < Math.min(a.end, b.end);
}

/**
 * Three-way block merge on Markdown documents.
 * Succeeds when local and remote edits touch disjoint blocks; returns `{ ok: false }` on overlap.
 */
export function threeWayMergeBlocks(base: string, local: string, remote: string): { ok: true; merged: string } | { ok: false } {
  const bNorm = String(base ?? "").replace(/\r\n/g, "\n");
  const lNorm = String(local ?? "").replace(/\r\n/g, "\n");
  const rNorm = String(remote ?? "").replace(/\r\n/g, "\n");

  if (lNorm === rNorm) return { ok: true, merged: lNorm };
  if (lNorm === bNorm) return { ok: true, merged: rNorm };
  if (rNorm === bNorm) return { ok: true, merged: lNorm };

  const baseBlocks = splitMarkdownBlocks(bNorm);
  const localBlocks = splitMarkdownBlocks(lNorm);
  const remoteBlocks = splitMarkdownBlocks(rNorm);

  const localHunks = diffBlocks(baseBlocks, localBlocks);
  const remoteHunks = diffBlocks(baseBlocks, remoteBlocks);

  for (const lh of localHunks) {
    for (const rh of remoteHunks) {
      if (hunksConflict(lh, rh)) return { ok: false };
    }
  }

  // Deduplicate identical hunks and sort in base order (insertions before replacements starting at the same index)
  const combined: Hunk[] = [...localHunks];
  for (const rh of remoteHunks) {
    if (!localHunks.some((lh) => lh.start === rh.start && lh.end === rh.end && arraysEqual(lh.rep, rh.rep))) {
      combined.push(rh);
    }
  }
  combined.sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));

  const out: string[] = [];
  let cursor = 0;
  for (const h of combined) {
    while (cursor < h.start) {
      out.push(baseBlocks[cursor++]);
    }
    out.push(...h.rep);
    cursor = h.end;
  }
  while (cursor < baseBlocks.length) {
    out.push(baseBlocks[cursor++]);
  }
  return { ok: true, merged: out.join("\n\n") };
}

/** Three-way merge on both page title and Markdown body. */
export function threeWayMergePage(
  base: { title: string; body: string },
  local: { title: string; body: string },
  remote: { title: string; body: string },
): { ok: true; title: string; body: string } | { ok: false } {
  const localTitleChanged = local.title.trim() !== base.title.trim();
  const remoteTitleChanged = remote.title.trim() !== base.title.trim();
  if (localTitleChanged && remoteTitleChanged && local.title.trim() !== remote.title.trim()) {
    return { ok: false };
  }
  const mergedTitle = localTitleChanged ? local.title.trim() : remote.title.trim();
  const bodyRes = threeWayMergeBlocks(base.body, local.body, remote.body);
  if (!bodyRes.ok) return { ok: false };
  return { ok: true, title: mergedTitle, body: bodyRes.merged };
}
