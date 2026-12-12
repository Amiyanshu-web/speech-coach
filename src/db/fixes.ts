import type { Database } from "bun:sqlite";

export type FixRow = {
  id: number;
  kind: string;
  said: string;
  better: string;
  reason: string;
  pattern: string;
  days: number;
  dictation_id: string;
  ts: string | null;
  asr_text: string | null;
  audio_status: string | null;
  text_status: string | null;
};

export const FIX_LIMIT = 3;

// One per pattern, the ones made on the most days (all time) first, then in the order they were made.
// Sound notes are hints, so they are left out, and so are issues from skipped dictations.
const fixesWhere = (coach: Database, dayCondition: "i.day = ?" | "i.day >= ?", day: string, limit: number): FixRow[] => {
  const rows = coach
    .query(
      `SELECT i.id, i.kind, i.said, i.better, i.reason, i.pattern, i.dictation_id,
         d.ts, d.asr_text, d.audio_status, d.text_status,
         (SELECT COUNT(DISTINCT j.day) FROM issues j WHERE j.pattern = i.pattern) AS days
       FROM issues i JOIN dictations d ON d.id = i.dictation_id
       WHERE ${dayCondition} AND i.kind <> 'sound' AND d.text_status = 'done'
       ORDER BY days DESC, i.id`,
    )
    .all(day) as FixRow[];
  const seen = new Set<string>();
  const out: FixRow[] = [];
  for (const row of rows) {
    if (seen.has(row.pattern)) continue;
    seen.add(row.pattern);
    out.push(row);
    if (out.length === limit) break;
  }
  return out;
};

// The mistakes to fix first on a day: one per pattern, the ones made on the most days first, then in
// the order they were made. Sound notes are hints, so they are left out. The website and the Slack
// message both use this list, so they always agree.
export const topFixes = (coach: Database, day: string, limit = FIX_LIMIT): FixRow[] =>
  fixesWhere(coach, "i.day = ?", day, limit);

// The same list over every day from sinceDay on, for the overlay.
export const recentFixes = (coach: Database, sinceDay: string, limit = FIX_LIMIT): FixRow[] =>
  fixesWhere(coach, "i.day >= ?", sinceDay, limit);
