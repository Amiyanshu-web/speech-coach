import type { Logger } from "../log";
import { err, ok, type Result } from "../result";

export type SlackMessage = { text: string; blocks: unknown[] };
export type SlackApi = { post: (message: SlackMessage) => Promise<Result<void>> };

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{
  status: number;
  text: () => Promise<string>;
}>;

const WEBHOOK_PREFIX = "https://hooks.slack.com/";
const BACKOFF_MS = [2_000, 8_000];
const TIMEOUT_MS = 10_000;

export const isWebhookUrl = (value: string): boolean => value.startsWith(WEBHOOK_PREFIX) && !/\s/.test(value);

const retryable = (status: number): boolean => status === 429 || status >= 500;

// The webhook URL is a secret: it never goes into a log line or an error message.
export const createSlackClient = ({
  webhookUrl,
  log,
  fetch: doFetch = fetch as unknown as FetchLike,
  sleep = (ms) => Bun.sleep(ms),
}: {
  webhookUrl: string;
  log: Logger;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}): SlackApi => {
  const post = async (message: SlackMessage): Promise<Result<void>> => {
    const body = JSON.stringify(message);
    let last = "";
    for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
      if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1] as number);
      try {
        const res = await doFetch(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.status === 200) return ok(undefined);
        const reason = (await res.text()).slice(0, 100);
        last = `slack replied ${res.status}: ${reason}`;
        if (!retryable(res.status)) break;
      } catch (e) {
        last = `slack request failed: ${e instanceof Error ? e.name : "unknown error"}`;
      }
      log.warn("slack post attempt failed", { attempt: attempt + 1, error: last });
    }
    return err(last);
  };
  return { post };
};
