import { homedir } from "node:os";
import { createClaudeClient } from "../clients/claude";
import { createGeminiClient } from "../clients/gemini";
import { createSlackClient, isWebhookUrl } from "../clients/slack";
import { loadEnv } from "../config/env";
import { resolvePaths } from "../config/paths";
import { openCoachDb } from "../db/coach";
import { getClaudeModel, getGeminiModels } from "../db/settings";
import { runMorning } from "../jobs/morning";
import { refreshOverlayFeed } from "../jobs/overlay-feed";
import { recordFailedStart } from "../jobs/runs";
import { createLogger } from "../log";
import { isUserActive } from "../idle";
import { notify } from "../notify";
import { portFromEnv } from "../web/server";

const sendNotice = (title: string, message: string): void => {
  notify({ title, message });
};

const main = async (): Promise<number> => {
  const log = createLogger();
  const paths = resolvePaths(homedir());
  const opened = openCoachDb(paths.coachDb);
  if (!opened.ok) {
    log.error("cannot open coach database", { error: opened.error.slice(0, 300) });
    sendNotice("Speech Coach", "Morning words failed: cannot open the database.");
    return 1;
  }
  const coach = opened.value;
  try {
    const env = await loadEnv(paths.envFile);
    if (!env.ok) {
      log.error("cannot load env file", { error: env.error.slice(0, 300) });
      const failure = recordFailedStart({ db: coach, kind: "morning", now: new Date(), error: env.error });
      if (failure.notify) sendNotice("Speech Coach", "Morning words failed: check the env file.");
      return 1;
    }
    const webhookUrl = env.value.slackWebhookUrl;
    if (webhookUrl !== undefined && !isWebhookUrl(webhookUrl)) {
      log.warn("SLACK_WEBHOOK_URL ignored: it must start with https://hooks.slack.com/");
    }
    const slack =
      webhookUrl !== undefined && isWebhookUrl(webhookUrl) ? createSlackClient({ webhookUrl, log }) : undefined;
    const claudeModel = getClaudeModel(coach);
    const geminiModels = getGeminiModels(coach);
    const result = await runMorning({
      coach,
      wisprPath: paths.wisprDb,
      claude: createClaudeClient({ apiKey: env.value.anthropicApiKey, model: claudeModel, log }),
      gemini: createGeminiClient({ apiKey: env.value.geminiApiKey, models: geminiModels, log }),
      log,
      now: () => new Date(),
      pid: process.pid,
      lockPath: `${paths.lockDir}/morning.lock`,
      notify: sendNotice,
      claudeModel,
      geminiModels,
      slack,
      isUserActive: () => isUserActive(),
      siteUrl: `http://127.0.0.1:${portFromEnv(process.env.SPEECH_COACH_PORT)}`,
    });
    // launchd starts this every 10 minutes; a skip is the normal case and is not logged.
    if (result.status !== "skipped") log.info("morning run finished", { status: result.status });
    return result.status === "failed" ? 1 : 0;
  } finally {
    refreshOverlayFeed({ coach, file: paths.overlayFeed, now: new Date(), log });
    coach.close();
  }
};

process.exit(await main());
