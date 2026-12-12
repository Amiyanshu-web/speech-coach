import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openCoachDb } from "../db/coach";
import { addDays } from "../domain/time";
import { createLogger } from "../log";
import {
  buildOverlayFeed,
  type FeedFs,
  MAX_FTS_QUERIES,
  nodeFeedFs,
  type OverlayFeed,
  refreshOverlayFeed,
  serializeFeed,
  writeFeedFile,
} from "./overlay-feed";

const TODAY = "2026-12-12";

let db: Database;
let nextId = 0;

beforeEach(() => {
  const r = openCoachDb(":memory:");
  if (!r.ok) throw new Error(r.error);
  db = r.value;
});
afterEach(() => db.close());

const addDictation = (day: string, text = "x", status = "done"): string => {
  const id = `d${nextId++}`;
  db.run(
    "INSERT INTO dictations (id, ts, day, asr_text, words, text_status, audio_status) VALUES (?, ?, ?, ?, 1, ?, 'done')",
    [id, `${day} 10:00:00.000 +00:00`, day, text, status],
  );
  return id;
};
const addIssue = (dictation: string, day: string, said: string, better: string, pattern: string) =>
  db.run("INSERT INTO issues (dictation_id, day, kind, said, better, reason, pattern) VALUES (?, ?, 'grammar', ?, ?, ?, ?)", [
    dictation, day, said, better, `reason for ${said}`, pattern,
  ]);
const addWord = (day: string, word: string, meaning = `meaning of ${word}`) =>
  db.run("INSERT INTO daily_words (day, word, meaning, example, from_sentence, say) VALUES (?, ?, ?, ?, ?, ?)", [
    day, word, meaning, `example of ${word}`, `you said ${word}`, `Say ${word} like this.`,
  ]);

const section = (feed: OverlayFeed, title: string) => feed.sections.find((s) => s.title === title);
const mains = (feed: OverlayFeed, title: string): string[] => (section(feed, title)?.items ?? []).map((i) => i.main);
const build = () => buildOverlayFeed(db, TODAY);

const SOURCE = readFileSync(join(import.meta.dir, "overlay-feed.ts"), "utf8");
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const CODE = stripComments(SOURCE);
const SQL_WORD = /\b(SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE|PRAGMA|ATTACH|VACUUM|WITH)\b/;
const sqlStrings = (code: string): string[] =>
  [...code.matchAll(/(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g)].map((m) => m[2] ?? "").filter((s) => SQL_WORD.test(s));

describe("buildOverlayFeed and serializeFeed", () => {
  test("builds the design's example feed and serializes it as indented JSON with a trailing newline", () => {
    addWord(TODAY, "terse", "brief and to the point");
    addWord(addDays(TODAY, -1), "succinct", "short and clear");
    for (const n of [1, 2, 3, 4]) addIssue(addDictation(addDays(TODAY, -20 * n)), addDays(TODAY, -20 * n), "few days", "a few days", "article:few");
    addIssue(addDictation(addDays(TODAY, -1)), addDays(TODAY, -1), "few days", "a few days", "article:few");
    const feed = build();
    expect(feed).toEqual({
      version: 1,
      day: TODAY,
      sections: [
        { title: "Use today", items: [{ main: "terse", note: "brief and to the point" }] },
        { title: "Not used yet", items: [{ main: "succinct", note: "short and clear" }] },
        { title: "Avoid", items: [{ main: "few days → a few days", note: "5 days" }] },
      ],
    });
    expect(serializeFeed(feed)).toBe(`${JSON.stringify(feed, null, 2)}\n`);
  });

  test("Use today lists today's words by word, clips the meaning to 8 words, and leaves out the say sentence", () => {
    addWord(TODAY, "zeal", "one two three four five six seven eight nine ten");
    addWord(TODAY, "apt", "fitting");
    expect(section(build(), "Use today")).toEqual({
      title: "Use today",
      items: [
        { main: "apt", note: "fitting" },
        { main: "zeal", note: "one two three four five six seven eight…" },
      ],
    });
  });

  test("leaves out a section with no items", () => {
    expect(build().sections).toEqual([]);
    addIssue(addDictation(TODAY), TODAY, "less people", "fewer people", "fewer");
    expect(build().sections.map((s) => s.title)).toEqual(["Avoid"]);
  });
});

describe("Not used yet", () => {
  test("takes words from the last 30 days before today, newest day first, then word", () => {
    addWord(addDays(TODAY, -31), "toolate");
    addWord(addDays(TODAY, -30), "oldest");
    addWord(addDays(TODAY, -2), "beta");
    addWord(addDays(TODAY, -2), "alpha");
    addWord(addDays(TODAY, -1), "newest");
    addWord(addDays(TODAY, 1), "tomorrow");
    expect(mains(build(), "Not used yet")).toEqual(["newest", "alpha", "beta", "oldest"]);
  });

  test("clips the note to 8 words", () => {
    addWord(addDays(TODAY, -1), "terse", "one two three four five six seven eight nine");
    expect(section(build(), "Not used yet")?.items).toEqual([{ main: "terse", note: "one two three four five six seven eight…" }]);
  });

  test("INV-8: a word used once stays, used twice from its own day on leaves, used twice only before its day stays", () => {
    const day = addDays(TODAY, -3);
    addWord(day, "once");
    addWord(day, "twice");
    addWord(day, "early");
    addDictation(day, "I said once here");
    addDictation(day, "I said twice here");
    addDictation(addDays(TODAY, -1), "and twice again");
    addDictation(addDays(day, -1), "early words");
    addDictation(addDays(day, -2), "early again");
    expect(mains(build(), "Not used yet")).toEqual(["early", "once"]);
  });

  test("INV-8: counts whole words only, case-insensitively", () => {
    addWord(addDays(TODAY, -1), "terse");
    addWord(addDays(TODAY, -1), "brisk");
    addDictation(addDays(TODAY, -1), "she spoke tersely");
    addDictation(addDays(TODAY, -1), "tersely again");
    addDictation(addDays(TODAY, -1), "A Brisk walk");
    addDictation(addDays(TODAY, -1), "BRISK pace");
    expect(mains(build(), "Not used yet")).toEqual(["terse"]);
  });

  test("INV-8: \"Terse\" today hides \"terse\" from older days", () => {
    addWord(TODAY, "Terse");
    addWord(addDays(TODAY, -4), "terse");
    const feed = build();
    expect(mains(feed, "Use today")).toEqual(["Terse"]);
    expect(section(feed, "Not used yet")).toBeUndefined();
  });

  test("INV-8: the same word on two past days shows once", () => {
    addWord(addDays(TODAY, -1), "apt");
    addWord(addDays(TODAY, -5), "Apt");
    expect(mains(build(), "Not used yet")).toEqual(["apt"]);
  });

  test("INV-8: no word, compared lowercased, appears twice across sections", () => {
    for (const [d, w] of [[0, "Apt"], [0, "zeal"], [-1, "apt"], [-2, "ZEAL"], [-3, "keen"], [-4, "Keen"], [-5, "deft"]] as const) addWord(addDays(TODAY, d), w);
    const words = build().sections.slice(0, 2).flatMap((s) => s.items.map((i) => i.main.toLowerCase()));
    expect(words).toEqual(["apt", "zeal", "keen", "deft"]);
  });

  test("keeps at most 5 words", () => {
    for (const w of ["a1", "b2", "c3", "d4", "e5", "f6", "g7"]) addWord(addDays(TODAY, -1), w);
    expect(mains(build(), "Not used yet")).toEqual(["a1", "b2", "c3", "d4", "e5"]);
  });

  test("matches a word as an FTS phrase, so quotes, hyphens and operators do not break the query", () => {
    const day = addDays(TODAY, -1);
    for (const w of ["well-known", 'say "hi"', "OR", "NEAR"]) addWord(day, w);
    addDictation(day, "a well-known fact");
    addDictation(day, "well known now");
    addDictation(day, "I say hi");
    addDictation(day, "say hi again");
    expect(mains(build(), "Not used yet")).toEqual(["NEAR", "OR"]);
  });

  test("skips a word with no letter or digit", () => {
    for (const w of ["...", "—", "apt"]) addWord(addDays(TODAY, -1), w);
    expect(mains(build(), "Not used yet")).toEqual(["apt"]);
  });
});

describe("Avoid", () => {
  test("shows up to 3 fixes from the last 7 days, clips each side to 6 words, and says the day count only above 1", () => {
    const old = addDays(TODAY, -7);
    addIssue(addDictation(old), old, "too old", "not shown", "old");
    const edge = addDays(TODAY, -6);
    addIssue(addDictation(edge), edge, "one two three four five six seven", "a b c d e f g", "long");
    addIssue(addDictation(addDays(TODAY, -40)), addDays(TODAY, -40), "few", "a few", "few");
    addIssue(addDictation(TODAY), TODAY, "few", "a few", "few");
    addIssue(addDictation(TODAY), TODAY, "third", "3rd", "p3");
    addIssue(addDictation(TODAY), TODAY, "fourth", "4th", "p4");
    expect(section(build(), "Avoid")?.items).toEqual([
      { main: "few → a few", note: "2 days" },
      { main: "one two three four five six… → a b c d e f…", note: "" },
      { main: "third → 3rd", note: "" },
    ]);
  });

  test("never shows an issue from a skipped app", () => {
    addIssue(addDictation(TODAY, "secret", "skipped"), TODAY, "hidden", "never", "skip");
    expect(section(build(), "Avoid")).toBeUndefined();
  });
});

describe("INV-10: buildOverlayFeed runs only SELECT statements", () => {
  test("the database bytes are unchanged after a build", () => {
    addWord(TODAY, "terse");
    addWord(addDays(TODAY, -1), "succinct");
    addIssue(addDictation(TODAY, "few days"), TODAY, "few days", "a few days", "article:few");
    const before = db.serialize();
    expect(build().sections.length).toBe(3);
    expect(Buffer.from(db.serialize()).equals(Buffer.from(before))).toBe(true);
  });

  test("every SQL string in the source starts with SELECT and the source calls no .run( or .exec(", () => {
    const sql = sqlStrings(CODE);
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.filter((s) => !s.trim().startsWith("SELECT"))).toEqual([]);
    expect(CODE).not.toContain(".run(");
    expect(CODE).not.toContain(".exec(");
  });
});

describe("INV-11: one feed build runs at most 150 FTS count queries and no network I/O", () => {
  test("31 days of 6 words, all used twice, runs at most MAX_FTS_QUERIES FTS executions", () => {
    expect(MAX_FTS_QUERIES).toBe(150);
    const words: string[] = [];
    for (let d = 1; d <= 31; d++) for (let i = 0; i < 6; i++) words.push(`w${d}x${i}`);
    words.forEach((w, n) => addWord(addDays(TODAY, -(Math.floor(n / 6) + 1)), w));
    addDictation(addDays(TODAY, -1), words.join(" "));
    addDictation(addDays(TODAY, -1), words.join(" "));

    let count = 0;
    const original = db.query.bind(db);
    const spy = spyOn(db, "query").mockImplementation(((sql: string) => {
      const stmt = original(sql);
      if (!sql.includes("MATCH")) return stmt;
      return new Proxy(stmt, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop === "get" || prop === "all")
            return (...args: unknown[]) => {
              count++;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as never);
    try {
      expect(section(build(), "Not used yet")).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(MAX_FTS_QUERIES);
  });

  test("the source has no fetch( and no node:http, node:https, node:net or clients/ import", () => {
    for (const bad of ["fetch(", "node:http", "node:https", "node:net", "clients/"]) expect(CODE).not.toContain(bad);
  });
});

describe("INV-1: the feed reads only coach.sqlite word, issue and dictation tables, never audio", () => {
  test("every FROM or JOIN table in the source is daily_words, issues, dictations or dictations_fts", () => {
    const tables = new Set([...CODE.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_]\w*)/g)].map((m) => m[1]));
    expect([...tables].filter((t) => !["daily_words", "issues", "dictations", "dictations_fts"].includes(t ?? ""))).toEqual([]);
    expect(tables.has("daily_words")).toBe(true);
    expect(tables.has("dictations_fts")).toBe(true);
  });

  test("the source contains no audio, wispr or flow.sqlite", () => {
    for (const bad of ["audio", "wispr", "flow.sqlite"]) expect(CODE.toLowerCase()).not.toContain(bad);
  });

  test("the serialized feed of a seeded database has no audio key", () => {
    addWord(TODAY, "terse");
    addWord(addDays(TODAY, -1), "succinct");
    addIssue(addDictation(TODAY), TODAY, "few days", "a few days", "article:few");
    const text = serializeFeed(build());
    expect(JSON.parse(text).sections.length).toBe(3);
    expect(text).not.toContain("audio");
  });
});

type FsCall = string[];

// An in-memory FeedFs with the real contract: "wx" write fails on an existing file, remove ignores a missing one.
const memoryFs = (files = new Map<string, string>(), over: Partial<FeedFs> = {}) => {
  const calls: FsCall[] = [];
  const fs: FeedFs = {
    read: (file) => {
      calls.push(["read", file]);
      return files.get(file) ?? null;
    },
    write: (file, text) => {
      calls.push(["write", file, text]);
      if (files.has(file)) throw new Error(`EEXIST: ${file}`);
      files.set(file, text);
    },
    rename: (from, to) => {
      calls.push(["rename", from, to]);
      const text = files.get(from);
      if (text === undefined) throw new Error(`ENOENT: ${from}`);
      files.set(to, text);
      files.delete(from);
    },
    remove: (file) => {
      calls.push(["remove", file]);
      files.delete(file);
    },
    chmod: (file, mode) => {
      calls.push(["chmod", file, mode.toString(8)]);
    },
    ...over,
  };
  return { files, calls, fs };
};

const FEED_FILE = "/data/overlay.json";
const PID = 4242;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const tempPattern = (file: string, pid: number) =>
  new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\.${pid}\\.${UUID}\\.tmp$`);
const writtenTemps = (calls: FsCall[]): string[] => calls.filter((c) => c[0] === "write").map((c) => c[1] ?? "");

let dir: string;
const withTmpDir = () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "overlay-feed-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
};
const tmpLeft = (): string[] => readdirSync(dir).filter((f) => f.endsWith(".tmp"));

describe("INV-4: writeFeedFile replaces the feed only by renaming a unique temp file from the same folder", () => {
  test("writes <file>.<pid>.<uuid>.tmp in the same folder, renames it over the file, and returns written", () => {
    const { files, calls, fs } = memoryFs();
    expect(writeFeedFile("A\n", FEED_FILE, fs, PID)).toEqual({ ok: true, value: "written" });
    const [temp] = writtenTemps(calls);
    expect(temp).toMatch(tempPattern(FEED_FILE, PID));
    expect(dirname(temp ?? "")).toBe(dirname(FEED_FILE));
    expect(calls).toEqual([
      ["read", FEED_FILE],
      ["write", temp ?? "", "A\n"],
      ["rename", temp ?? "", FEED_FILE],
    ]);
    expect([...files]).toEqual([[FEED_FILE, "A\n"]]);
  });

  test("two writes from the same pid use different temp names", () => {
    const { calls, fs } = memoryFs();
    writeFeedFile("A\n", FEED_FILE, fs, PID);
    writeFeedFile("B\n", FEED_FILE, fs, PID);
    const temps = writtenTemps(calls);
    expect(temps.length).toBe(2);
    expect(new Set(temps).size).toBe(2);
  });

  test("two interleaved writers each leave a complete file and no temp file", () => {
    const inner: { result?: unknown } = {};
    const mem = memoryFs();
    const realRename = mem.fs.rename;
    let first = true;
    mem.fs.rename = (from, to) => {
      if (first) {
        first = false;
        inner.result = writeFeedFile("B\n".repeat(50), FEED_FILE, mem.fs, PID);
        expect(mem.files.get(FEED_FILE)).toBe("B\n".repeat(50));
      }
      realRename(from, to);
    };
    expect(writeFeedFile("A\n".repeat(50), FEED_FILE, mem.fs, PID)).toEqual({ ok: true, value: "written" });
    expect(inner.result).toEqual({ ok: true, value: "written" });
    const temps = writtenTemps(mem.calls);
    expect(temps.length).toBe(2);
    expect(new Set(temps).size).toBe(2);
    expect([...mem.files]).toEqual([[FEED_FILE, "A\n".repeat(50)]]);
  });

  test("a failing write returns err with the error text and removes the temp file", () => {
    const { files, calls, fs } = memoryFs(new Map([[FEED_FILE, "old\n"]]), {
      write: (file, text) => {
        calls.push(["write", file, text]);
        throw new Error("disk full");
      },
    });
    const r = writeFeedFile("new\n", FEED_FILE, fs, PID);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("disk full");
    const [temp] = writtenTemps(calls);
    expect(calls).toContainEqual(["remove", temp ?? ""]);
    expect(calls.some((c) => c[0] === "rename")).toBe(false);
    expect([...files]).toEqual([[FEED_FILE, "old\n"]]);
  });

  test("a failing rename returns err, removes the temp file and keeps the old file", () => {
    const { files, calls, fs } = memoryFs(new Map([[FEED_FILE, "old\n"]]), {
      rename: (from, to) => {
        calls.push(["rename", from, to]);
        throw new Error("rename refused");
      },
    });
    const r = writeFeedFile("new\n", FEED_FILE, fs, PID);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("rename refused");
    const [temp] = writtenTemps(calls);
    expect(calls.at(-1)).toEqual(["remove", temp ?? ""]);
    expect([...files]).toEqual([[FEED_FILE, "old\n"]]);
  });

  describe("on a real folder", () => {
    withTmpDir();

    test("a write that fails after creating the temp leaves no *.tmp file", () => {
      const file = join(dir, "overlay.json");
      let wrote = false;
      const fs: FeedFs = {
        ...nodeFeedFs,
        write: (f, t) => {
          nodeFeedFs.write(f, t);
          wrote = true;
          throw new Error("disk full");
        },
      };
      expect(writeFeedFile("new\n", file, fs).ok).toBe(false);
      expect(wrote).toBe(true);
      expect(tmpLeft()).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
    });

    test("a failing rename leaves no *.tmp file and the old content in place", () => {
      const file = join(dir, "overlay.json");
      writeFileSync(file, "old\n");
      let renamed = false;
      const fs: FeedFs = {
        ...nodeFeedFs,
        rename: () => {
          renamed = true;
          throw new Error("rename refused");
        },
      };
      expect(writeFeedFile("new\n", file, fs).ok).toBe(false);
      expect(renamed).toBe(true);
      expect(tmpLeft()).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe("old\n");
    });

    test("a successful write leaves only the feed file", () => {
      const file = join(dir, "overlay.json");
      expect(writeFeedFile("new\n", file)).toEqual({ ok: true, value: "written" });
      expect(readdirSync(dir)).toEqual(["overlay.json"]);
      expect(readFileSync(file, "utf8")).toBe("new\n");
    });
  });
});

describe("INV-5: the feed file has mode 0600", () => {
  withTmpDir();

  test("a new feed file has mode 0600", () => {
    const file = join(dir, "overlay.json");
    expect(writeFeedFile("new\n", file)).toEqual({ ok: true, value: "written" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a 0644 feed file from before is replaced by a 0600 one", () => {
    const file = join(dir, "overlay.json");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o644);
    expect(writeFeedFile("new\n", file)).toEqual({ ok: true, value: "written" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  test("a 0644 feed file with the same text becomes 0600 and the result is unchanged", () => {
    const file = join(dir, "overlay.json");
    writeFileSync(file, "same\n");
    chmodSync(file, 0o644);
    expect(writeFeedFile("same\n", file)).toEqual({ ok: true, value: "unchanged" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("same\n");
  });
});

describe("INV-11: writeFeedFile writes the file only when its content changed", () => {
  test("the same text again returns unchanged and calls neither write nor rename", () => {
    const { calls, fs } = memoryFs(new Map([[FEED_FILE, "same\n"]]));
    expect(writeFeedFile("same\n", FEED_FILE, fs, PID)).toEqual({ ok: true, value: "unchanged" });
    expect(calls).toEqual([
      ["read", FEED_FILE],
      ["chmod", FEED_FILE, "600"],
    ]);
  });

  describe("on a real folder", () => {
    withTmpDir();

    test("a second write of the same text returns unchanged and leaves the file's inode and mtime alone", () => {
      const file = join(dir, "overlay.json");
      expect(writeFeedFile("same\n", file)).toEqual({ ok: true, value: "written" });
      const before = statSync(file);
      expect(writeFeedFile("same\n", file)).toEqual({ ok: true, value: "unchanged" });
      const after = statSync(file);
      expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    });
  });
});

describe("nodeFeedFs", () => {
  withTmpDir();

  test("read returns null for a missing file and the text for an existing one", () => {
    const file = join(dir, "f.json");
    expect(nodeFeedFs.read(file)).toBeNull();
    writeFileSync(file, "text\n");
    expect(nodeFeedFs.read(file)).toBe("text\n");
  });

  test("write creates the file with mode 0600 and refuses to overwrite an existing file", () => {
    const file = join(dir, "f.tmp");
    nodeFeedFs.write(file, "one\n");
    expect(readdirSync(dir)).toEqual(["f.tmp"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => nodeFeedFs.write(file, "two\n")).toThrow();
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  test("rename moves the file and remove ignores a missing file", () => {
    const from = join(dir, "a.tmp");
    const to = join(dir, "b.json");
    writeFileSync(from, "x\n");
    nodeFeedFs.rename(from, to);
    expect(readdirSync(dir)).toEqual(["b.json"]);
    nodeFeedFs.remove(to);
    expect(readdirSync(dir)).toEqual([]);
    expect(() => nodeFeedFs.remove(to)).not.toThrow();
  });
});

describe("INV-3: refreshOverlayFeed never throws and returns void", () => {
  // 05:00 UTC on 13 Dec is 19:00 on 12 Dec at UTC-10 (getTimezoneOffset 600).
  const NOW = new Date("2026-12-13T05:00:00.000Z");
  const offsetOf = () => 600;
  const capture = () => {
    const lines: string[] = [];
    return { lines, log: createLogger((line) => lines.push(line), () => new Date(0)) };
  };
  const seed = () => {
    addWord(TODAY, "terse");
    addWord(addDays(TODAY, -1), "succinct");
    addIssue(addDictation(TODAY), TODAY, "few days", "a few days", "article:few");
  };
  const expectOneWarn = (lines: string[]) => {
    expect(lines.length).toBe(1);
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(line.level).toBe("warn");
    expect(line.message).toBe("overlay feed not updated");
    expect(typeof line.error).toBe("string");
    expect((line.error as string).length).toBeGreaterThan(0);
    expect((line.error as string).length).toBeLessThanOrEqual(300);
    return line;
  };

  test("on success writes serializeFeed(buildOverlayFeed(coach, todayLocal(now, offsetOf))) and logs nothing", () => {
    seed();
    const { files, fs } = memoryFs();
    const { lines, log } = capture();
    const result: void = refreshOverlayFeed({ coach: db, file: FEED_FILE, now: NOW, log, offsetOf, fs });
    expect(result).toBeUndefined();
    expect(files.get(FEED_FILE)).toBe(serializeFeed(buildOverlayFeed(db, TODAY)));
    expect(JSON.parse(files.get(FEED_FILE) ?? "{}").day).toBe(TODAY);
    expect(lines).toEqual([]);
  });

  test("a closed database logs one warn line and does not throw", () => {
    const r = openCoachDb(":memory:");
    if (!r.ok) throw new Error(r.error);
    const closed = r.value;
    closed.close();
    const { files, calls, fs } = memoryFs();
    const { lines, log } = capture();
    expect(() => refreshOverlayFeed({ coach: closed, file: FEED_FILE, now: NOW, log, offsetOf, fs })).not.toThrow();
    expectOneWarn(lines);
    expect(calls.some((c) => c[0] === "write" || c[0] === "rename")).toBe(false);
    expect(files.size).toBe(0);
  });

  test("an fs whose write throws a long error logs one warn line cut to 300 chars and does not throw", () => {
    seed();
    const { fs } = memoryFs(new Map(), {
      write: () => {
        throw new Error(`disk full ${"x".repeat(1000)}`);
      },
    });
    const { lines, log } = capture();
    expect(() => refreshOverlayFeed({ coach: db, file: FEED_FILE, now: NOW, log, offsetOf, fs })).not.toThrow();
    expect(expectOneWarn(lines).error).toContain("disk full");
  });

  test("an fs whose read throws logs one warn line and does not throw", () => {
    seed();
    const { fs } = memoryFs(new Map(), {
      read: () => {
        throw new Error("permission denied");
      },
    });
    const { lines, log } = capture();
    expect(() => refreshOverlayFeed({ coach: db, file: FEED_FILE, now: NOW, log, offsetOf, fs })).not.toThrow();
    expect(expectOneWarn(lines).error).toContain("permission denied");
  });
});

const finallyBlock = (source: string): string => {
  const start = source.indexOf("} finally {");
  if (start === -1) return "";
  const open = source.indexOf("{", start + 1);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}") depth--;
    if (depth === 0) return source.slice(open + 1, i);
  }
  return "";
};

describe("INV-3: the morning and night CLIs refresh the feed in their finally block", () => {
  for (const name of ["morning", "nightly"]) {
    const source = readFileSync(join(import.meta.dir, `../cli/${name}.ts`), "utf8");

    test(`src/cli/${name}.ts imports refreshOverlayFeed`, () => {
      expect(source).toContain('import { refreshOverlayFeed } from "../jobs/overlay-feed";');
    });

    test(`src/cli/${name}.ts calls refreshOverlayFeed( before coach.close() inside finally`, () => {
      const block = finallyBlock(source);
      expect(block).toContain("coach.close()");
      const refresh = block.indexOf("refreshOverlayFeed(");
      expect(refresh).toBeGreaterThanOrEqual(0);
      expect(refresh).toBeLessThan(block.indexOf("coach.close()"));
    });
  }
});
