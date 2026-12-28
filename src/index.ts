import process from "node:process";

import { info, setFailed } from "@actions/core";
import { context, getOctokit } from "@actions/github";
import { GitHub } from "@actions/github/lib/utils";
import { App } from "@octokit/app";
import { createWebMiddleware, type Webhooks } from "@octokit/webhooks";
import { createEnv } from "@t3-oss/env-core";
import cliTruncate from "cli-truncate";
import { collapseWhiteSpace } from "collapse-white-space";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { split as splitSentences } from "sentence-splitter";
import { z } from "zod";

/** CodeRabbit’s rating for how risky it is to merge a pull request as it currently stands. */
export type CodeRabbitMergeRisk = {
  /** An explanation of the risk. */
  readonly explanation: string;
  /** The full Git SHA of the commit covered by the risk. */
  readonly gitCommitSha: string;
  /** The level of risk. */
  readonly level: "Minimal" | "Low" | "Moderate" | "High" | "Critical";
};

/** Linear’s Risk Score for a pull request. */
type LinearRiskScore = {
  /** Up to 8 explanations of the risk, each up to 200 characters long. */
  readonly explanations: readonly string[];
  /** The level of risk. */
  readonly level: 1 | 2 | 3 | 4;
  /** The plugin this entry is for. */
  readonly plugin: "riskScore";
  /** The full Git SHA of the commit covered by the risk or `undefined` to apply the score to all commits. */
  readonly sha: string | undefined;
};

/** Map CodeRabbit’s Merge Risk level to Linear’s Risk Score level. */
export type CodeRabbitMergeRiskLevelToLinearRiskScoreLevel = Readonly<
  Record<CodeRabbitMergeRisk["level"], LinearRiskScore["level"]>
>;

/** The Linear Risk Score level for each CodeRabbit Merge Risk level unless it’s set otherwise, as in action.yaml. */
export const defaultLinearRiskScoreLevels: CodeRabbitMergeRiskLevelToLinearRiskScoreLevel = {
  Critical: 4,
  High: 3,
  Low: 1,
  Minimal: 1,
  Moderate: 2,
};

/** Linear Risk Score level display names. */
const linearRiskScoreLevelNames: Readonly<Record<LinearRiskScore["level"], string>> = {
  1: "Low",
  2: "Typical",
  3: "High",
  4: "Very high",
};

/**
 * The fields `run` reads from an `issue_comment` event’s payload, which GitHub sends to a workflow or to a GitHub App’s
 * webhook.
 */
const issueCommentPayloadSchema = z.object({
  comment: z.object({ id: z.number(), user: z.object({ login: z.string() }).nullable() }),
  issue: z.object({ number: z.number(), pull_request: z.looseObject({}).optional() }),
  repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
});

export type IssueCommentPayload = z.infer<typeof issueCommentPayloadSchema>;

/** Linear’s name for a risk level, such as `very-high`, as its number. Ignores case, spaces, dashes and underscores. */
export const linearRiskScoreLevelSchema = z
  .string()
  .toLowerCase()
  .overwrite((value) => value.replaceAll(/[\s_-]/gu, ""))
  .pipe(z.enum(["low", "typical", "high", "veryhigh"]))
  .transform((name) => ({ high: 3, low: 1, typical: 2, veryhigh: 4 } as const)[name]);

/** Strip Markdown and HTML. */
const stripMarkdown = (markdown: string): string =>
  collapseWhiteSpace(
    fromMarkdown(markdown)
      .children.map((node) => toString(node, { includeHtml: false }))
      .join(" "),
    { trim: true },
  );

/**
 * Extract the Merge Risk rating from CodeRabbit’s pull request summary comment, or `null` for a comment without a Merge
 * Risk section.
 */
export const extractCodeRabbitMergeRisk = (commentBody: string): CodeRabbitMergeRisk | null => {
  const sectionRegex = /<!-- final_review_risk_start -->(?<section>[\s\S]*?)<!-- final_review_risk_end -->/u;
  const section = sectionRegex.exec(commentBody)?.groups?.section;

  if (section === undefined) {
    return null;
  }

  // “294f083…” ← “<!-- final_review_risk_coverage:{…,"coveredCommitId":"294f083…", …}”
  const gitCommitShaRegex = /final_review_risk_coverage:.*?"coveredCommitId":\s*"(?<gitCommitSha>[\da-f]{40})"/u;
  const gitCommitSha = gitCommitShaRegex.exec(section)?.groups?.gitCommitSha;

  // “Merge Risk: 🟡 Moderate · up to 294f0” ← “**Merge Risk:** **🟡 Moderate** · up to `294f0`”
  const lineRegex = /<!-- final_review_risk_label(?<line>[\s\S]*?)-->/u;
  const lineText = stripMarkdown(section.replace(lineRegex, "$<line>"));

  // “Moderate” ← “Merge Risk: 🟡 Moderate · up to 294f0”
  const levelRegex = /Merge Risk:\P{L}*(?<level>\p{L}+)/iu;
  const level = levelRegex.exec(lineText)?.groups?.level;

  // “Lorem ipsum dolor sit amet…” ← “<!-- final_review_risk_coverage:{…} -->\n\nThis retries…”
  const explanationRegex = /final_review_risk_coverage:.*? -->(?<explanation>[\s\S]*)/u;
  const explanationMarkdown = explanationRegex.exec(section)?.groups?.explanation ?? "";

  // CodeRabbit doesn’t localize this string. For real, you’ll see it prepended to an explanation in a different language.
  const pathFiltersNotice = "Path filters excluded changed files. This rating applies only to the assessed changes.";

  // “” ← “[View Merge Risk details in Change Stack](https://app.coderabbit.ai/…)”
  const linkLineRegex = /^[ \t]*\[[^\]\n]*\]\([^)\n]*\)[ \t]*$/gmu;
  const explanation = stripMarkdown(explanationMarkdown.replaceAll(linkLineRegex, "").replace(pathFiltersNotice, ""));

  if (gitCommitSha === undefined) {
    throw new Error("CodeRabbit’s Merge Risk Git commit SHA wasn’t found.");
  }

  if (level === undefined) {
    throw new Error("CodeRabbit’s Merge Risk level wasn’t found.");
  }

  const knownLevel = z.enum(["Minimal", "Low", "Moderate", "High", "Critical"]).safeParse(level);

  if (!knownLevel.success) {
    throw new Error(`CodeRabbit’s Merge Risk level "${level}" isn’t one this action knows.`);
  }

  return {
    explanation,
    gitCommitSha,
    level: knownLevel.data,
  };
};

/** Convert a CodeRabbit Merge Risk to a Linear Risk Score. */
export const convertToLinearRiskScore = (
  mergeRisk: CodeRabbitMergeRisk,
  levels: CodeRabbitMergeRiskLevelToLinearRiskScoreLevel,
): LinearRiskScore => ({
  explanations: splitSentences(mergeRisk.explanation)
    .filter((node) => node.type === "Sentence")
    .map((sentence) => cliTruncate(sentence.raw, 200, { position: "middle" }))
    .slice(0, 8),
  level: levels[mergeRisk.level],
  plugin: "riskScore",
  sha: mergeRisk.gitCommitSha,
});

/** Sync the Merge Risk from the CodeRabbit comment that triggered an `issue_comment` event. */
export const run = async ({
  getAuthor,
  levels,
  octokit,
  payload,
}: {
  getAuthor: () => Promise<string> | string;
  levels: CodeRabbitMergeRiskLevelToLinearRiskScoreLevel;
  octokit: ReturnType<typeof getOctokit>;
  payload: IssueCommentPayload;
}): Promise<void> => {
  if (payload.issue.pull_request === undefined) {
    info("The comment isn’t on a pull request. Skipping.");
    return;
  }

  if (payload.comment.user?.login !== "coderabbitai[bot]") {
    info("The comment isn’t from CodeRabbit. Skipping.");
    return;
  }

  const repository = {
    owner: payload.repository.owner.login,
    repo: payload.repository.name,
  };

  // Refetch the comment because it might be out of date by the time this action runs.
  const { data } = await octokit.rest.issues.getComment({
    ...repository,
    comment_id: payload.comment.id,
  });

  const codeRabbitComment = z.object({ body: z.string() }).parse(data);
  const codeRabbitMergeRisk = extractCodeRabbitMergeRisk(codeRabbitComment.body);

  if (codeRabbitMergeRisk === null) {
    info("CodeRabbit’s comment has no Merge Risk section. Skipping.");
    return;
  }

  const author = await getAuthor();

  const commentList = await octokit.paginate(octokit.rest.issues.listComments, {
    ...repository,
    issue_number: payload.issue.number,
    per_page: 100,
  });

  const linearRiskScore = convertToLinearRiskScore(codeRabbitMergeRisk, levels);

  // Escaping `>` keeps a `-->` in CodeRabbit’s text from ending the HTML comment early.
  const commentBodyHidden = `<!-- linear:extension ${JSON.stringify({ plugins: [linearRiskScore], version: 1 }).replaceAll(">", String.raw`\u003E`)} -->`;
  const commentBodyVisible = `Synced CodeRabbit’s Merge Risk (${codeRabbitMergeRisk.level}) to Linear’s [Risk Score](https://linear.review/${repository.owner}/${repository.repo}/pull/${payload.issue.number}) (${linearRiskScoreLevelNames[linearRiskScore.level]}).`;
  const commentBody = `${commentBodyHidden}\n${commentBodyVisible}`;

  const currentComment = commentList.find(
    (listedComment) =>
      listedComment.user?.login === author &&
      listedComment.body?.startsWith("<!-- linear:extension ") === true &&
      listedComment.body.includes(`"plugin":"riskScore"`),
  );

  const description = `Linear Risk Level ${linearRiskScore.level} for CodeRabbit’s ${codeRabbitMergeRisk.level} Merge Risk`;

  if (currentComment?.body === commentBody) {
    info(`${description} was already posted.`);
    return;
  }

  if (currentComment === undefined) {
    await octokit.rest.issues.createComment({
      ...repository,
      body: commentBody,
      issue_number: payload.issue.number,
    });
    info(`Posted ${description}.`);
    return;
  }

  await octokit.rest.issues.updateComment({
    ...repository,
    body: commentBody,
    comment_id: currentComment.id,
  });
  info(`Updated to ${description}.`);
};

/** Entry point for the GitHub Action. */
export const main = async (): Promise<void> => {
  try {
    const environment = createEnv({
      emptyStringAsUndefined: true,
      runtimeEnv: process.env,
      server: {
        GITHUB_EVENT_NAME: z.literal("issue_comment"),
        "INPUT_CODERABBIT-MERGE-RISK-LEVEL-CRITICAL": linearRiskScoreLevelSchema,
        "INPUT_CODERABBIT-MERGE-RISK-LEVEL-HIGH": linearRiskScoreLevelSchema,
        "INPUT_CODERABBIT-MERGE-RISK-LEVEL-LOW": linearRiskScoreLevelSchema,
        "INPUT_CODERABBIT-MERGE-RISK-LEVEL-MINIMAL": linearRiskScoreLevelSchema,
        "INPUT_CODERABBIT-MERGE-RISK-LEVEL-MODERATE": linearRiskScoreLevelSchema,
        "INPUT_GITHUB-TOKEN": z.string(),
      },
    });

    await run({
      getAuthor: () => "github-actions[bot]",
      levels: {
        Critical: environment["INPUT_CODERABBIT-MERGE-RISK-LEVEL-CRITICAL"],
        High: environment["INPUT_CODERABBIT-MERGE-RISK-LEVEL-HIGH"],
        Low: environment["INPUT_CODERABBIT-MERGE-RISK-LEVEL-LOW"],
        Minimal: environment["INPUT_CODERABBIT-MERGE-RISK-LEVEL-MINIMAL"],
        Moderate: environment["INPUT_CODERABBIT-MERGE-RISK-LEVEL-MODERATE"],
      },
      octokit: getOctokit(environment["INPUT_GITHUB-TOKEN"]),
      payload: issueCommentPayloadSchema.parse(context.payload),
    });
  } catch (error) {
    setFailed(String(error));
  }
};

/** Sync Merge Risk when there’s a CodeRabbit comment. */
export const registerGitHubAppEvents = (
  webhooks: Pick<Webhooks<{ octokit: ReturnType<typeof getOctokit> }>, "on">,
  { getAuthor }: { getAuthor: () => Promise<string> },
): void => {
  const environment = createEnv({
    emptyStringAsUndefined: true,
    runtimeEnv: process.env,
    server: {
      CODERABBIT_MERGE_RISK_LEVEL_CRITICAL: linearRiskScoreLevelSchema.default(defaultLinearRiskScoreLevels.Critical),
      CODERABBIT_MERGE_RISK_LEVEL_HIGH: linearRiskScoreLevelSchema.default(defaultLinearRiskScoreLevels.High),
      CODERABBIT_MERGE_RISK_LEVEL_LOW: linearRiskScoreLevelSchema.default(defaultLinearRiskScoreLevels.Low),
      CODERABBIT_MERGE_RISK_LEVEL_MINIMAL: linearRiskScoreLevelSchema.default(defaultLinearRiskScoreLevels.Minimal),
      CODERABBIT_MERGE_RISK_LEVEL_MODERATE: linearRiskScoreLevelSchema.default(defaultLinearRiskScoreLevels.Moderate),
    },
  });

  webhooks.on(["issue_comment.created", "issue_comment.edited"], async ({ octokit, payload }) => {
    await run({
      getAuthor,
      levels: {
        Critical: environment.CODERABBIT_MERGE_RISK_LEVEL_CRITICAL,
        High: environment.CODERABBIT_MERGE_RISK_LEVEL_HIGH,
        Low: environment.CODERABBIT_MERGE_RISK_LEVEL_LOW,
        Minimal: environment.CODERABBIT_MERGE_RISK_LEVEL_MINIMAL,
        Moderate: environment.CODERABBIT_MERGE_RISK_LEVEL_MODERATE,
      },
      octokit,
      payload,
    });
  });
};

/** Handle a webhook request to the GitHub App, which syncs the Merge Risk on every repository the app is installed on. */
export const receiveGitHubWebhook = async (request: Request): Promise<Response> => {
  const environment = createEnv({
    emptyStringAsUndefined: true,
    runtimeEnv: process.env,
    server: {
      GITHUB_APP_CLIENT_ID: z.string(),
      GITHUB_APP_PRIVATE_KEY: z.string(),
      GITHUB_WEBHOOK_SECRET: z.string(),
    },
  });

  const githubApp = new App({
    Octokit: GitHub.defaults({ request: { fetch } }),
    appId: environment.GITHUB_APP_CLIENT_ID,
    privateKey: environment.GITHUB_APP_PRIVATE_KEY,
    webhooks: { secret: environment.GITHUB_WEBHOOK_SECRET },
  });

  registerGitHubAppEvents(githubApp.webhooks, {
    getAuthor: async () => {
      const { data } = await githubApp.octokit.rest.apps.getAuthenticated();
      const { slug } = z.object({ slug: z.string() }).parse(data);
      return `${slug}[bot]`;
    },
  });

  return z.instanceof(Response).parse(await createWebMiddleware(githubApp.webhooks)(request));
};
