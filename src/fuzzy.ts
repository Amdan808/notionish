/**
 * Fuzzy title matching for the ⌘O switcher.
 *
 * Subsequence matching, the way Obsidian's quick switcher behaves: every character of the
 * query must appear in order, but not necessarily adjacent. Ranked so that tight runs and
 * word starts win, because that is what makes "kale" put "Kale" above "Lacinato kale salad".
 */

export interface FuzzyResult {
  score: number;
  /** Indices in the original string that matched, for highlighting. */
  indices: number[];
}

const WORD_START = /[\s\-_/.,()[\]{}:;'"!?]/;

export function fuzzyMatch(query: string, text: string): FuzzyResult | null {
  const q = query.trim().toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, indices: [] };

  const lower = text.toLowerCase();
  const indices: number[] = [];
  let score = 0;
  let from = 0;
  let last = -2;

  for (const ch of q) {
    const found = lower.indexOf(ch, from);
    if (found === -1) return null;

    if (found === last + 1) score += 6; // adjacent: strong evidence
    if (found === 0 || WORD_START.test(lower[found - 1])) score += 4; // word start
    score -= Math.min(6, found - from); // penalty for the gap we had to skip

    indices.push(found);
    last = found;
    from = found + 1;
  }

  // Prefer shorter titles, and titles where the match starts early.
  score -= Math.floor(indices[0] / 4);
  score -= Math.floor(text.length / 24);

  return { score, indices };
}

/** Split a string into runs, marking which characters matched. */
export function highlight(
  text: string,
  indices: number[],
): { text: string; hit: boolean }[] {
  const set = new Set(indices);
  const out: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else out.push({ text: text[i], hit });
  }
  return out;
}
