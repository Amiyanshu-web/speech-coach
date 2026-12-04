import Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "../log";
import { describeError } from "../log";
import { type Result, err, ok } from "../result";

export const TEXT_MAX_TOKENS = 32000;
export const LESSON_MAX_TOKENS = 32000;
export const WORDS_MAX_TOKENS = 8000;

export type JsonSchema = Record<string, unknown>;

export type ClaudeError = {
  kind: "refusal" | "max_tokens" | "schema" | "api";
  message: string;
};

export type StructuredRequest<T> = {
  system: string;
  user: string;
  schema: JsonSchema;
  maxTokens: number;
  validate: (x: unknown) => x is T;
};

export type ClaudeApi = {
  structured<T>(req: StructuredRequest<T>): Promise<Result<T, ClaudeError>>;
  listModelIds(): Promise<Result<string[]>>;
};

type SdkMessage = Pick<Anthropic.Message, "stop_reason" | "content" | "stop_details">;

export type ClaudeSdkLike = {
  messages: {
    stream(body: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }): { finalMessage(): Promise<SdkMessage> };
  };
  models: { list(): AsyncIterable<{ id: string }> };
};

const fromAnthropic = (client: Anthropic): ClaudeSdkLike => ({
  messages: client.messages,
  models: { list: () => client.models.list() },
});

// An APIError message embeds the response body, so only status and type are safe to log.
export const describeClaudeError = (e: unknown): string => {
  if (e instanceof Anthropic.APIError) {
    const parts = [e.status === undefined ? e.name : String(e.status), e.type].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );
    return parts.join(" ");
  }
  return describeError(e);
};

// One request may stall for an hour when the Mac sleeps or changes network mid-stream.
export const REQUEST_TIMEOUT_MS = 10 * 60_000;
export const RETRY_BACKOFF_MS = [5_000, 20_000];

// Retry dropped connections, timeouts, rate limits and server errors; a 4xx such as a bad key or request fails at once.
export const isRetryable = (e: unknown): boolean => {
  if (!(e instanceof Anthropic.APIError) || e.status === undefined) return true;
  return e.status === 408 || e.status === 409 || e.status === 429 || e.status >= 500;
};

export const createClaudeClient = ({
  apiKey,
  model,
  log,
  sdk,
  sleep = (ms) => Bun.sleep(ms),
  timeoutMs = REQUEST_TIMEOUT_MS,
}: {
  apiKey: string;
  model: string;
  log: Logger;
  sdk?: ClaudeSdkLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): ClaudeApi => {
  const client = sdk ?? fromAnthropic(new Anthropic({ apiKey }));

  const structured = async <T>(req: StructuredRequest<T>): Promise<Result<T, ClaudeError>> => {
    let message: SdkMessage | undefined;
    for (let attempt = 0; message === undefined; attempt++) {
      try {
        message = await client.messages
          .stream(
            {
              model,
              max_tokens: req.maxTokens,
              system: req.system,
              messages: [{ role: "user", content: req.user }],
              output_config: { format: { type: "json_schema", schema: req.schema }, effort: "medium" },
            },
            { signal: AbortSignal.timeout(timeoutMs) },
          )
          .finalMessage();
      } catch (e) {
        const error = describeClaudeError(e);
        const wait = RETRY_BACKOFF_MS[attempt];
        if (wait === undefined || !isRetryable(e)) {
          log.error("claude request failed", { error, attempts: attempt + 1 });
          return err({ kind: "api", message: error });
        }
        log.warn("claude request failed, retrying", { error, attempt: attempt + 1, waitMs: wait });
        await sleep(wait);
      }
    }
    if (message.stop_reason === "refusal") {
      const category = message.stop_details?.category;
      log.warn("claude refused the request", category ? { category } : {});
      return err({ kind: "refusal", message: "model refused the request" });
    }
    if (message.stop_reason === "max_tokens") {
      log.warn("claude hit max_tokens", { maxTokens: req.maxTokens });
      return err({ kind: "max_tokens", message: "response hit max_tokens" });
    }
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return err({ kind: "schema", message: "response text is not valid JSON" });
    }
    if (!req.validate(parsed)) {
      return err({ kind: "schema", message: "response failed validation" });
    }
    return ok(parsed);
  };

  const listModelIds = async (): Promise<Result<string[]>> => {
    try {
      const ids: string[] = [];
      for await (const m of client.models.list()) ids.push(m.id);
      return ok(ids);
    } catch (e) {
      const message = describeClaudeError(e);
      log.error("claude model list failed", { error: message });
      return err(message);
    }
  };

  return { structured, listModelIds };
};
