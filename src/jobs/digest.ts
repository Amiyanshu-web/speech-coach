import type { Database } from "bun:sqlite";
import type { SlackMessage } from "../clients/slack";
import { addDays } from "../domain/time";

export const FIX_LIMIT = 3;
const QUOTE_WORDS = 20;

type FixRow = { said: string; better: string; reason: string; pattern: string; days: number };
type WordRow = { word: string; meaning: string; example: string; from_sentence: string; say: string };

// Slack mrkdwn treats &, < and > as control characters; ~ * _ ` would open formatting inside a mark.
export const escapeMrkdwn = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[~*_`]/g, "");

export const clip = (s: string, max = QUOTE_WORDS): string => {
  const words = s.trim().split(/\s+/);
  return words.length <= max ? words.join(" ") : `${words.slice(0, max).join(" ")}…`;
};

// verbatim: Slack does not turn plain words like @here or #channel into mentions or links.
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text, verbatim: true }] });
const DIVIDER = { type: "divider" };
const num = (n: number): string => n.toLocaleString("en-US");

const topFixes = (coach: Database, day: string): FixRow[] => {
  const rows = coach
    .query(
      `SELECT i.said, i.better, i.reason, i.pattern,
         (SELECT COUNT(DISTINCT j.day) FROM issues j WHERE j.pattern = i.pattern) AS days
       FROM issues i JOIN dictations d ON d.id = i.dictation_id
       WHERE i.day = ? AND i.kind <> 'sound' AND d.text_status = 'done'
       ORDER BY days DESC, i.id`,
    )
    .all(day) as FixRow[];
  const seen = new Set<string>();
  const out: FixRow[] = [];
  for (const row of rows) {
    if (seen.has(row.pattern)) continue;
    seen.add(row.pattern);
    out.push(row);
    if (out.length === FIX_LIMIT) break;
  }
  return out;
};

type Totals = { words: number; unchecked: number; issues: number };

const dayTotals = (coach: Database, day: string): Totals => {
  const sum = (statuses: string) =>
    (
      coach
        .query(`SELECT COALESCE(SUM(words), 0) AS n FROM dictations WHERE text_status IN ${statuses} AND day = ?`)
        .get(day) as { n: number }
    ).n;
  const issues = coach
    .query(
      "SELECT COUNT(*) AS n FROM issues i JOIN dictations d ON d.id = i.dictation_id WHERE i.day = ? AND d.text_status = 'done'",
    )
    .get(day) as { n: number };
  return { words: sum("('done')"), unchecked: sum("('pending','failed')"), issues: issues.n };
};

const totalsLine = (t: Totals): string => {
  const unchecked = `${num(t.unchecked)} words not checked yet. The night job tries them again tonight.`;
  if (t.words === 0) return t.unchecked === 0 ? "*Yesterday:* no dictation." : `*Yesterday:* ${unchecked}`;
  const checked = `*Yesterday:* ${num(t.words)} words spoken, ${num(t.issues)} to improve.`;
  return t.unchecked === 0 ? checked : `${checked} ${unchecked}`;
};

const fixText = (f: FixRow): string => {
  const repeat = f.days > 1 ? `  _(${f.days} days)_` : "";
  return `~${escapeMrkdwn(clip(f.said))}~  →  *${escapeMrkdwn(clip(f.better))}*${repeat}\n${escapeMrkdwn(f.reason)}`;
};

const wordText = (w: WordRow): string => {
  const lines = [`*${escapeMrkdwn(w.word)}*: ${escapeMrkdwn(w.meaning)}`];
  if (w.from_sentence.trim()) lines.push(`You said: _"${escapeMrkdwn(clip(w.from_sentence))}"_`);
  if (w.say.trim()) lines.push(`Say: "${escapeMrkdwn(clip(w.say))}"`);
  lines.push(`Example: "${escapeMrkdwn(w.example)}"`);
  return lines.join("\n");
};

// The morning message: yesterday's top fixes and today's words, with links to the website for the rest.
export const buildDigest = ({
  coach,
  today,
  siteUrl,
}: {
  coach: Database;
  today: string;
  siteUrl: string;
}): SlackMessage => {
  const yesterday = addDays(today, -1);
  const totals = dayTotals(coach, yesterday);
  const fixes = topFixes(coach, yesterday);
  const words = coach
    .query("SELECT word, meaning, example, from_sentence, say FROM daily_words WHERE day = ? ORDER BY word")
    .all(today) as WordRow[];

  const blocks: unknown[] = [];
  blocks.push(section(totalsLine(totals)));
  if (fixes.length > 0) {
    blocks.push(section(fixes.length === 1 ? "*Fix of the day*" : `*Top ${fixes.length} fixes*`));
    for (const f of fixes) blocks.push(section(fixText(f)));
  }
  if (words.length > 0) {
    blocks.push(DIVIDER, section("*Words for today*"));
    for (const w of words) blocks.push(section(wordText(w)));
  }
  blocks.push(
    DIVIDER,
    context(`<${siteUrl}/?day=${yesterday}|All of yesterday's mistakes>   ·   <${siteUrl}/|Open Speech Coach>`),
  );

  const parts: string[] = [];
  if (fixes.length > 0) parts.push(`${fixes.length} ${fixes.length === 1 ? "fix" : "fixes"}`);
  if (words.length > 0) parts.push(`${words.length} new words`);
  const text = parts.length > 0 ? `Speech Coach: ${parts.join(" and ")} for today` : "Speech Coach: nothing new today";
  return { text, blocks };
};
