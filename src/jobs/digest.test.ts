import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openCoachDb } from "../db/coach";
import { buildDigest, clip, escapeMrkdwn } from "./digest";

const TODAY = "2026-12-03";
const YESTERDAY = "2026-12-02";
const SITE = "http://127.0.0.1:4777";

let db: Database;
let nextId = 0;

beforeEach(() => {
  const r = openCoachDb(":memory:");
  if (!r.ok) throw new Error(r.error);
  db = r.value;
});
afterEach(() => db.close());

const addDictation = (day: string, words: number, status = "done"): string => {
  const id = `d${nextId++}`;
  db.run(
    "INSERT INTO dictations (id, ts, day, asr_text, words, text_status, audio_status) VALUES (?, ?, ?, 'x', ?, ?, 'done')",
    [id, `${day} 10:00:00.000 +00:00`, day, words, status],
  );
  return id;
};
const addIssue = (dictation: string, day: string, said: string, better: string, pattern: string, kind = "grammar") =>
  db.run("INSERT INTO issues (dictation_id, day, kind, said, better, reason, pattern) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    dictation, day, kind, said, better, `reason for ${said}`, pattern,
  ]);
const addWord = (word: string, say = "") =>
  db.run("INSERT INTO daily_words (day, word, meaning, example, from_sentence, say) VALUES (?, ?, ?, ?, ?, ?)", [
    TODAY, word, `meaning of ${word}`, `example of ${word}`, `you said ${word}`, say,
  ]);

const texts = (blocks: unknown[]): string[] =>
  blocks.flatMap((b) => {
    const block = b as { text?: { text: string }; elements?: { text: string }[] };
    return block.text ? [block.text.text] : (block.elements ?? []).map((e) => e.text);
  });

describe("buildDigest", () => {
  test("puts yesterday's totals, the top fixes, today's words and the website links in that order", () => {
    const d = addDictation(YESTERDAY, 1225);
    addIssue(d, YESTERDAY, "few days", "a few days", "article:few");
    addWord("terse", "Keep the summary terse.");
    const { text, blocks } = buildDigest({ coach: db, today: TODAY, siteUrl: SITE });
    expect(text).toBe("Speech Coach: 1 fix and 1 new words for today");
    expect(texts(blocks)).toEqual([
      "*Yesterday:* 1,225 words spoken, 1 to improve.",
      "*Fix of the day*",
      "~few days~  →  *a few days*\nreason for few days",
      "*Words for today*",
      '*terse*: meaning of terse\nYou said: _"you said terse"_\nSay: "Keep the summary terse."\nExample: "example of terse"',
      `<${SITE}/?day=${YESTERDAY}|All of yesterday's mistakes>   ·   <${SITE}/|Open Speech Coach>`,
    ]);
  });

  test("shows at most 3 fixes, repeats first, one per pattern, and skips sound notes", () => {
    const old = addDictation("2026-11-20", 10);
    addIssue(old, "2026-11-20", "few", "a few", "article:few");
    addIssue(addDictation("2026-11-25", 10), "2026-11-25", "few", "a few", "article:few");
    const d = addDictation(YESTERDAY, 100);
    addIssue(d, YESTERDAY, "one new", "fix one", "p1");
    addIssue(d, YESTERDAY, "two new", "fix two", "p2");
    addIssue(d, YESTERDAY, "two again", "fix two", "p2");
    addIssue(d, YESTERDAY, "few", "a few", "article:few");
    addIssue(d, YESTERDAY, "three new", "fix three", "p3");
    addIssue(d, YESTERDAY, "tomato", "toMAHto", "sound:t", "sound");
    const lines = texts(buildDigest({ coach: db, today: TODAY, siteUrl: SITE }).blocks);
    expect(lines).toContain("*Top 3 fixes*");
    expect(lines.filter((l) => l.includes("→"))).toEqual([
      "~few~  →  *a few*  _(3 days)_\nreason for few",
      "~one new~  →  *fix one*\nreason for one new",
      "~two new~  →  *fix two*\nreason for two new",
    ]);
  });

  test("counts only analysed dictations, like the website", () => {
    addIssue(addDictation(YESTERDAY, 50), YESTERDAY, "a", "b", "p");
    addIssue(addDictation(YESTERDAY, 70, "skipped"), YESTERDAY, "c", "d", "q");
    const lines = texts(buildDigest({ coach: db, today: TODAY, siteUrl: SITE }).blocks);
    expect(lines[0]).toBe("*Yesterday:* 50 words spoken, 1 to improve.");
    expect(lines.join("\n")).not.toContain("~c~");
  });

  test("says how many words are not checked yet when the night job failed or has not run", () => {
    addDictation(YESTERDAY, 324, "failed");
    expect(texts(buildDigest({ coach: db, today: TODAY, siteUrl: SITE }).blocks)[0]).toBe(
      "*Yesterday:* 324 words not checked yet. The night job tries them again tonight.",
    );
    addDictation(YESTERDAY, 100);
    addDictation(YESTERDAY, 6, "pending");
    expect(texts(buildDigest({ coach: db, today: TODAY, siteUrl: SITE }).blocks)[0]).toBe(
      "*Yesterday:* 100 words spoken, 0 to improve. 330 words not checked yet. The night job tries them again tonight.",
    );
  });

  test("with no dictation yesterday and no words: says so, still links the website", () => {
    const { text, blocks } = buildDigest({ coach: db, today: TODAY, siteUrl: SITE });
    expect(text).toBe("Speech Coach: nothing new today");
    expect(texts(blocks)).toEqual([
      "*Yesterday:* no dictation.",
      `<${SITE}/?day=${YESTERDAY}|All of yesterday's mistakes>   ·   <${SITE}/|Open Speech Coach>`,
    ]);
  });

  test("a word with an empty say line shows no Say line", () => {
    addWord("terse");
    const lines = texts(buildDigest({ coach: db, today: TODAY, siteUrl: SITE }).blocks);
    expect(lines.join("\n")).not.toContain("Say:");
  });
});

describe("buildDigest mentions", () => {
  test("every text object is verbatim, so a dictated @here or #general is not turned into a mention", () => {
    const d = addDictation(YESTERDAY, 10);
    addIssue(d, YESTERDAY, "ping @here now", "ping the team", "p");
    const { blocks } = buildDigest({ coach: db, today: TODAY, siteUrl: SITE });
    const objects = blocks.flatMap((b) => {
      const block = b as { text?: { verbatim?: boolean }; elements?: { verbatim?: boolean }[] };
      return block.text ? [block.text] : (block.elements ?? []);
    });
    expect(objects.length).toBeGreaterThan(0);
    for (const o of objects) expect(o.verbatim).toBe(true);
  });
});

describe("escapeMrkdwn", () => {
  test("escapes &, < and > and drops the characters that open Slack formatting", () => {
    expect(escapeMrkdwn("a < b & c > d")).toBe("a &lt; b &amp; c &gt; d");
    expect(escapeMrkdwn("<!channel> ~x~ *y* _z_ `w`")).toBe("&lt;!channel&gt; x y z w");
  });
});

describe("clip", () => {
  test("keeps up to 20 words and marks a cut with an ellipsis", () => {
    const long = Array.from({ length: 25 }, (_, i) => `w${i}`).join(" ");
    expect(clip("short  line ")).toBe("short line");
    expect(clip(long)).toBe(`${Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ")}…`);
  });
});
