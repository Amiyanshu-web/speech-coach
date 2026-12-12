import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openCoachDb } from "./coach";
import * as fixes from "./fixes";

let db: Database;
let nextId = 0;

beforeEach(() => {
  const r = openCoachDb(":memory:");
  if (!r.ok) throw new Error(r.error);
  db = r.value;
});
afterEach(() => db.close());

const addDictation = (day: string, status = "done"): string => {
  const id = `d${nextId++}`;
  db.run(
    "INSERT INTO dictations (id, ts, day, asr_text, words, text_status, audio_status) VALUES (?, ?, ?, 'x', 10, ?, 'done')",
    [id, `${day} 10:00:00.000 +00:00`, day, status],
  );
  return id;
};
const addIssue = (dictation: string, day: string, said: string, pattern: string, kind = "grammar") =>
  db.run("INSERT INTO issues (dictation_id, day, kind, said, better, reason, pattern) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    dictation, day, kind, said, `better ${said}`, `reason ${said}`, pattern,
  ]);
const fix = (day: string, said: string, pattern: string, kind = "grammar", status = "done") =>
  addIssue(addDictation(day, status), day, said, pattern, kind);

// Asserts the function exists first, so a missing export fails as an assertion.
const recent = (since: string, limit?: number) => {
  expect(typeof fixes.recentFixes).toBe("function");
  return fixes.recentFixes(db, since, limit);
};
const saids = (rows: fixes.FixRow[]) => rows.map((r) => r.said);

describe("recentFixes", () => {
  test("includes the since day and later, and excludes the day before", () => {
    fix("2026-12-05", "too early", "p0");
    fix("2026-12-06", "on the edge", "p1");
    fix("2026-12-09", "later", "p2");
    expect(saids(recent("2026-12-06")).sort()).toEqual(["later", "on the edge"]);
  });

  test("skips sound issues and issues of skipped dictations", () => {
    fix("2026-12-07", "tomato", "sound:t", "sound");
    fix("2026-12-07", "from a skipped app", "p1", "grammar", "skipped");
    fix("2026-12-07", "kept", "p2");
    expect(saids(recent("2026-12-06"))).toEqual(["kept"]);
  });

  test("returns one row per pattern, the one with the lowest id", () => {
    fix("2026-12-07", "first", "p1");
    fix("2026-12-08", "second", "p1");
    const rows = recent("2026-12-06");
    expect(saids(rows)).toEqual(["first"]);
  });

  test("ranks by all-time distinct days, then by id", () => {
    fix("2026-12-07", "once", "single");
    fix("2026-12-07", "twice new", "double");
    fix("2026-11-01", "twice old", "double");
    fix("2026-12-08", "once too", "single2");
    const rows = recent("2026-12-06");
    expect(saids(rows)).toEqual(["twice new", "once", "once too"]);
    expect(rows.map((r) => r.days)).toEqual([2, 1, 1]);
  });

  test("stops at the limit, which defaults to FIX_LIMIT", () => {
    for (let n = 0; n < 5; n++) fix("2026-12-07", `s${n}`, `p${n}`);
    expect(saids(recent("2026-12-06", 2))).toEqual(["s0", "s1"]);
    expect(recent("2026-12-06")).toHaveLength(fixes.FIX_LIMIT);
  });
});

describe("topFixes", () => {
  test("keeps one day only, one row per pattern, ranked by all-time days", () => {
    fix("2026-12-06", "other day", "p9");
    fix("2026-11-20", "old double", "double");
    fix("2026-12-07", "single", "single");
    fix("2026-12-07", "double", "double");
    fix("2026-12-07", "double again", "double");
    fix("2026-12-07", "tomato", "sound:t", "sound");
    expect(saids(fixes.topFixes(db, "2026-12-07"))).toEqual(["double", "single"]);
    expect(saids(fixes.topFixes(db, "2026-12-07", 1))).toEqual(["double"]);
  });
});
