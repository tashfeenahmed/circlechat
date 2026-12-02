// SPDX-License-Identifier: AGPL-3.0-only
// Line-by-line LCS diff shared by agent instruction history and page version history.

export interface DiffLine {
  type: "same" | "add" | "del";
  text: string;
}

/** Compare `base` (current) against `target` (chosen version). */
export function diffLines(base: string, target: string): DiffLine[] {
  const a = base === "" ? [] : base.split("\n");
  const b = target === "" ? [] : target.split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 250_000) {
    let start = 0;
    while (start < n && start < m && a[start] === b[start]) start++;
    let endA = n - 1;
    let endB = m - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }
    const out: DiffLine[] = [];
    for (let i = 0; i < start; i++) out.push({ type: "same", text: a[i] });
    for (let i = start; i <= endA; i++) out.push({ type: "del", text: a[i] });
    for (let j = start; j <= endB; j++) out.push({ type: "add", text: b[j] });
    for (let i = endA + 1; i < n; i++) out.push({ type: "same", text: a[i] });
    return out;
  }
  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
      else dp[row + j] = Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "same", text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      out.push({ type: "del", text: a[i] });
      i++;
    } else {
      out.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: "del", text: a[i++] });
  while (j < m) out.push({ type: "add", text: b[j++] });
  return out;
}
