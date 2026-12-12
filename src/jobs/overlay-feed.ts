import type { Database } from "bun:sqlite";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { recentFixes } from "../db/fixes";
import { addDays, type OffsetOf, todayLocal } from "../domain/time";
import { describeError, type Logger } from "../log";
import { err, ok, type Result } from "../result";
import { clip } from "./digest";

export type OverlayItem = { main: string; note: string };
export type OverlaySection = { title: string; items: OverlayItem[] };
export type OverlayFeed = { version: 1; day: string; sections: OverlaySection[] };

export const MAX_FTS_QUERIES = 150;
const NOTE_WORDS = 8;
const FIX_WORDS = 6;
const UNUSED_LIMIT = 5;
const UNUSED_DAYS = 30;
const AVOID_DAYS = 7;
const AVOID_LIMIT = 3;
const MAX_WARN_LENGTH = 300;

type WordRow = { day: string; word: string; meaning: string };

// An FTS5 phrase: wrapped in quotes, inner quotes doubled, so operators and hyphens match as text.
const ftsPhrase = (word: string): string => `"${word.replaceAll('"', '""')}"`;

const usesSince = (coach: Database, word: string, day: string): number =>
  (
    coach
      .query(
        `SELECT COUNT(*) AS n FROM dictations_fts JOIN dictations d ON d.rowid = dictations_fts.rowid
         WHERE dictations_fts MATCH ? AND d.day >= ?`,
      )
      .get(ftsPhrase(word), day) as { n: number }
  ).n;

const useToday = (coach: Database, today: string): WordRow[] =>
  coach.query("SELECT day, word, meaning FROM daily_words WHERE day = ? ORDER BY word").all(today) as WordRow[];

// Older words used in fewer than 2 dictations since the day they were suggested, newest day first.
// The LIMIT caps the FTS count queries at MAX_FTS_QUERIES whatever the table holds.
const notUsedYet = (coach: Database, today: string, taken: Set<string>): WordRow[] => {
  const rows = coach
    .query("SELECT day, word, meaning FROM daily_words WHERE day >= ? AND day < ? ORDER BY day DESC, word LIMIT ?")
    .all(addDays(today, -UNUSED_DAYS), today, MAX_FTS_QUERIES) as WordRow[];
  const seen = new Set(taken);
  const out: WordRow[] = [];
  for (const row of rows) {
    const key = row.word.toLowerCase();
    if (seen.has(key) || !/[\p{L}\p{N}]/u.test(row.word)) continue;
    if (usesSince(coach, row.word, row.day) >= 2) continue;
    seen.add(key);
    out.push(row);
    if (out.length === UNUSED_LIMIT) break;
  }
  return out;
};

const wordItem = (w: WordRow): OverlayItem => ({ main: w.word, note: clip(w.meaning, NOTE_WORDS) });

export const buildOverlayFeed = (coach: Database, today: string): OverlayFeed => {
  const todays = useToday(coach, today);
  const unused = notUsedYet(coach, today, new Set(todays.map((w) => w.word.toLowerCase())));
  const avoid = recentFixes(coach, addDays(today, -(AVOID_DAYS - 1)), AVOID_LIMIT).map((f) => ({
    main: `${clip(f.said, FIX_WORDS)} → ${clip(f.better, FIX_WORDS)}`,
    note: f.days > 1 ? `${f.days} days` : "",
  }));
  const sections: OverlaySection[] = [
    { title: "Use today", items: todays.map(wordItem) },
    { title: "Not used yet", items: unused.map(wordItem) },
    { title: "Avoid", items: avoid },
  ];
  return { version: 1, day: today, sections: sections.filter((s) => s.items.length > 0) };
};

export const serializeFeed = (feed: OverlayFeed): string => `${JSON.stringify(feed, null, 2)}\n`;

export type FeedFs = {
  read: (file: string) => string | null;
  write: (file: string, text: string) => void;
  rename: (from: string, to: string) => void;
  remove: (file: string) => void;
  chmod: (file: string, mode: number) => void;
};

export const nodeFeedFs: FeedFs = {
  read: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  write: (file, text) => writeFileSync(file, text, { flag: "wx", mode: 0o600 }),
  rename: (from, to) => renameSync(from, to),
  remove: (file) => rmSync(file, { force: true }),
  chmod: (file, mode) => chmodSync(file, mode),
};

export const writeFeedFile = (
  text: string,
  file: string,
  fs: FeedFs = nodeFeedFs,
  pid: number = process.pid,
): Result<"written" | "unchanged"> => {
  let temp: string | null = null;
  let renamed = false;
  try {
    if (fs.read(file) === text) {
      // A file left by an older version may be 0644; tighten it without rewriting.
      fs.chmod(file, 0o600);
      return ok("unchanged");
    }
    temp = `${file}.${pid}.${crypto.randomUUID()}.tmp`;
    fs.write(temp, text);
    fs.rename(temp, file);
    renamed = true;
    return ok("written");
  } catch (e) {
    return err(describeError(e));
  } finally {
    if (temp !== null && !renamed) {
      try {
        fs.remove(temp);
      } catch {
        // The temp file stays; the write already failed and reports that error.
      }
    }
  }
};

export const refreshOverlayFeed = ({
  coach,
  file,
  now,
  log,
  offsetOf,
  fs = nodeFeedFs,
}: {
  coach: Database;
  file: string;
  now: Date;
  log: Logger;
  offsetOf?: OffsetOf;
  fs?: FeedFs;
}): void => {
  try {
    const text = serializeFeed(buildOverlayFeed(coach, todayLocal(now, offsetOf)));
    const written = writeFeedFile(text, file, fs);
    if (!written.ok) log.warn("overlay feed not updated", { error: written.error.slice(0, MAX_WARN_LENGTH) });
  } catch (e) {
    log.warn("overlay feed not updated", { error: describeError(e) });
  }
};
