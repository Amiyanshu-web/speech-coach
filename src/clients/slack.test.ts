import { describe, expect, test } from "bun:test";
import { createLogger } from "../log";
import { createSlackClient, isWebhookUrl } from "./slack";

const URL = "https://hooks.slack.com/services/T000/B000/SENTINEL-secret-part";
const MESSAGE = { text: "hello", blocks: [{ type: "divider" }] };

const client = (answers: (number | Error)[]) => {
  const calls: { url: string; body: string; headers: Record<string, string>; signal: AbortSignal }[] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  const api = createSlackClient({
    webhookUrl: URL,
    log: createLogger((l) => {
      lines.push(l);
    }),
    fetch: async (url, init) => {
      calls.push({ url, body: init.body, headers: init.headers, signal: init.signal });
      const next = answers[calls.length - 1] ?? 200;
      if (next instanceof Error) throw next;
      return { status: next, text: async () => (next === 200 ? "ok" : "no_service") };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { api, calls, sleeps, lines };
};

describe("isWebhookUrl", () => {
  test("accepts a Slack hooks URL and rejects anything else", () => {
    expect(isWebhookUrl(URL)).toBe(true);
    expect(isWebhookUrl("http://hooks.slack.com/services/x")).toBe(false);
    expect(isWebhookUrl("https://example.com/hooks.slack.com/")).toBe(false);
    expect(isWebhookUrl(`${URL} extra`)).toBe(false);
  });
});

describe("createSlackClient.post", () => {
  test("sends the message as JSON to the webhook once when Slack answers 200", async () => {
    const { api, calls, sleeps } = client([200]);
    expect(await api.post(MESSAGE)).toEqual({ ok: true, value: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL);
    expect(calls[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual(MESSAGE);
    expect(sleeps).toEqual([]);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("retries a timed-out request", async () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    const { api, calls, lines } = client([timeout as unknown as Error, 200]);
    expect((await api.post(MESSAGE)).ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(lines.some((l) => l.includes("TimeoutError"))).toBe(true);
  });

  test("retries a network error and a 500, waiting 2 s then 8 s, and succeeds on the third try", async () => {
    const { api, calls, sleeps } = client([new Error("ECONNRESET"), 500, 200]);
    expect((await api.post(MESSAGE)).ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2_000, 8_000]);
  });

  test("gives up after three tries and returns the last reason", async () => {
    const { api, calls } = client([503, 503, 429]);
    const result = await api.post(MESSAGE);
    expect(calls).toHaveLength(3);
    expect(result).toEqual({ ok: false, error: "slack replied 429: no_service" });
  });

  test("does not retry a 404 (a removed webhook)", async () => {
    const { api, calls } = client([404]);
    expect((await api.post(MESSAGE)).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("never puts the webhook URL in a log line or an error, even when fetch throws with it", async () => {
    const { api, lines } = client([new Error(`failed to fetch ${URL}`), 500, 500]);
    const result = await api.post(MESSAGE);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain("SENTINEL");
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
  });
});
