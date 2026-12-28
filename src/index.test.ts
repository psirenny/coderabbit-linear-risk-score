import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { info, setFailed } from "@actions/core";
import { App } from "@octokit/app";
import { Webhooks } from "@octokit/webhooks";
import { getConnectorMetadata, getToken } from "@vercel/connect";
import { createConnectWebhookVerifier } from "@vercel/connect/chat";
import { createEmulator } from "emulate";
import { Miniflare } from "miniflare";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import actionYaml from "../action.yaml?raw";
import codeRabbitSummaryComment202610 from "./fixtures/coderabbit-summary-comment-2026-10.txt?raw";
import codeRabbitSummaryComment202611 from "./fixtures/coderabbit-summary-comment-2026-11.txt?raw";
import codeRabbitSummaryComment202612 from "./fixtures/coderabbit-summary-comment-2026-12.txt?raw";
import githubEvent from "./fixtures/github-event.json" with { type: "json" };
import linearRiskScoreComment202610 from "./fixtures/linear-risk-score-comment-2026-10.txt?raw";
import linearRiskScoreComment202611 from "./fixtures/linear-risk-score-comment-2026-11.txt?raw";
import linearRiskScoreComment202612 from "./fixtures/linear-risk-score-comment-2026-12.txt?raw";
import type { IssueCommentPayload } from "./index.ts";

vi.mock(import("@actions/core"));
vi.mock(import("@vercel/connect"));
vi.mock(import("@vercel/connect/chat"));

const gitCommitSha = "294f083a5327a7cdb2f8cbf90a93b625a38021bd";
const mergeRiskCoverageText = `<!-- final_review_risk_coverage:{"coveredCommitId":"${gitCommitSha}"} -->`;

const createLinearExtensionText = (level: 1 | 2 | 3 | 4): string =>
  `<!-- linear:extension {"plugins":[{"explanations":[],"level":${level},"plugin":"riskScore","sha":"${gitCommitSha}"}],"version":1} -->`;

const linearRiskScoreTexts = {
  1: "Synced CodeRabbit’s Merge Risk (Low) to Linear’s [Risk Score](https://linear.review/octo/repo/pull/1) (Low).",
  2: "Synced CodeRabbit’s Merge Risk (Moderate) to Linear’s [Risk Score](https://linear.review/octo/repo/pull/1) (Typical).",
};

const createLinearRiskScoreComment = (level: 1 | 2): string =>
  `${createLinearExtensionText(level)}\n${linearRiskScoreTexts[level]}`;

const createCodeRabbitSection = (content: string): string =>
  `<!-- final_review_risk_start -->\n${content}\n<!-- final_review_risk_end -->`;

const github = await createEmulator({
  port: 0,
  seed: {
    github: {
      apps: [
        {
          app_id: 12_345,
          installations: [{ account: "octo", installation_id: 7 }],
          permissions: { issues: "read", pull_requests: "write" },
          slug: "coderabbit-linear-risk-score",
        },
      ],
      repos: [{ name: "repo", owner: "octo" }],
      users: [{ login: "coderabbitai[bot]" }, { login: "github-actions[bot]" }, { login: "octo" }],
    },
    tokens: {
      "coderabbit-token": { login: "coderabbitai[bot]" },
      "octo-token": { login: "octo" },
      secret: { login: "github-actions[bot]" },
    },
  },
  service: "github",
});

const { value: appPrivateKey } = z
  .object({ value: z.string() })
  .parse(github.generatedSecrets.find(({ kind }) => kind === "github.app_private_key"));

const stubActionsEnv = (inputMap: Readonly<Record<string, string>> = {}): void => {
  const { inputs: defaultInputMap } = z
    .object({
      inputs: z.record(
        z.string(),
        z.object({ default: z.string() }).transform((input) => input.default),
      ),
    })
    .parse(parse(actionYaml));

  vi.stubEnv("GITHUB_EVENT_NAME", "issue_comment");

  for (const [name, value] of Object.entries({ ...defaultInputMap, "github-token": "secret", ...inputMap })) {
    vi.stubEnv(`INPUT_${name.toUpperCase()}`, value);
  }
};

const stubAppEnv = (variableMap: Readonly<Record<string, string>> = {}): void => {
  for (const [name, value] of Object.entries({
    GITHUB_APP_CLIENT_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: appPrivateKey,
    GITHUB_WEBHOOK_SECRET: "webhook-secret",
    ...variableMap,
  })) {
    vi.stubEnv(name, value);
  }
};

// @actions/github reads GITHUB_API_URL and the event file when it’s first imported, so it and the code that uses it are
// imported after.
vi.stubEnv("GITHUB_API_URL", github.url);
vi.stubEnv("GITHUB_EVENT_PATH", fileURLToPath(new URL("fixtures/github-event.json", import.meta.url)));
const { getOctokit } = await import("@actions/github");
const { GitHub } = await import("@actions/github/lib/utils");
const {
  convertToLinearRiskScore,
  defaultLinearRiskScoreLevels,
  extractCodeRabbitMergeRisk,
  linearRiskScoreLevelSchema,
  main,
  receiveGitHubWebhook,
  run,
} = await import("./index.ts");
const { default: vercelHandler } = await import("./webhooks/vercel.ts");

const octo = getOctokit("octo-token");
const codeRabbit = getOctokit("coderabbit-token");

const githubActions = getOctokit("secret");

const openPullRequest = async (codeRabbitCommentBody: string): Promise<void> => {
  const { data: mainBranch } = await octo.rest.git.getRef({ owner: "octo", ref: "heads/main", repo: "repo" });

  await octo.rest.git.createRef({
    owner: "octo",
    ref: "refs/heads/retry",
    repo: "repo",
    sha: mainBranch.object.sha,
  });

  await octo.rest.repos.createOrUpdateFileContents({
    branch: "retry",
    content: Buffer.from("retry();").toString("base64"),
    message: "Retry failed webhook deliveries",
    owner: "octo",
    path: "send.ts",
    repo: "repo",
  });

  await octo.rest.pulls.create({
    base: "main",
    head: "retry",
    owner: "octo",
    repo: "repo",
    title: "Retry failed webhook deliveries",
  });

  await codeRabbit.rest.issues.createComment({
    body: codeRabbitCommentBody,
    issue_number: 1,
    owner: "octo",
    repo: "repo",
  });
};

const otherComments = async (): Promise<{ body?: string; login?: string }[]> => {
  const commentList = await octo.paginate(octo.rest.issues.listComments, {
    issue_number: 1,
    owner: "octo",
    per_page: 100,
    repo: "repo",
  });

  return commentList
    .filter(({ user }) => user?.login !== "coderabbitai[bot]")
    .map(({ body, user }) => ({ body, login: user?.login }));
};

const runAsAction = async (overrides?: Partial<IssueCommentPayload>): Promise<void> =>
  run({
    getAuthor: () => "github-actions[bot]",
    levels: defaultLinearRiskScoreLevels,
    octokit: githubActions,
    payload: { ...githubEvent, ...overrides },
  });

const webhookRequest = async ({
  payload,
  secret = "webhook-secret",
  url = "https://coderabbit-linear-risk-score.vercel.app/api/github/webhooks",
}: { payload?: Partial<typeof githubEvent>; secret?: string; url?: URL | string } = {}): Promise<Request> => {
  const body = JSON.stringify({ ...githubEvent, installation: { id: 7 }, ...payload });

  return new Request(url, {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      "x-github-event": "issue_comment",
      "x-hub-signature-256": await new Webhooks({ secret }).sign(body),
    },
    method: "POST",
  });
};

/** Request a token from GitHub. */
const createInstallationToken = async (): Promise<string> => {
  const app = new App({ Octokit: GitHub, appId: "12345", privateKey: appPrivateKey });
  const authentication = await app.octokit.auth({ installationId: 7, type: "installation" });
  return z.object({ token: z.string() }).parse(authentication).token;
};

/** Mock Vercel Connect. */
const stubVercelConnect = async (): Promise<void> => {
  vi.stubEnv("GITHUB_CONNECTOR", "github/coderabbit-linear-risk-score");
  vi.mocked(createConnectWebhookVerifier).mockReturnValue(vi.fn<() => Promise<true>>().mockResolvedValue(true));
  vi.mocked(getToken).mockResolvedValue(await createInstallationToken());
  vi.mocked(getConnectorMetadata).mockResolvedValue({
    createdAt: 0,
    id: "scl_coderabbit_linear_risk_score",
    name: "coderabbit-linear-risk-score",
    service: "github",
    type: "github",
    uid: "github/coderabbit-linear-risk-score",
    updatedAt: 0,
    vendor: { appSlug: "coderabbit-linear-risk-score" },
  });
};

/** Start the Cloudflare worker. */
const startCloudflareWorker = async (): Promise<URL> => {
  const distFileDirectoryUrl = new URL("../dist/", import.meta.url);
  const relativeFilePathList = await readdir(distFileDirectoryUrl, { recursive: true });
  const worker = new Miniflare({
    workers: [
      {
        config: {
          compatibilityDate: "2026-11-17",
          compatibilityFlags: ["nodejs_compat"],
          env: {
            GITHUB_API_URL: { type: "text", value: github.url },
            GITHUB_APP_CLIENT_ID: { type: "text", value: "12345" },
            GITHUB_APP_PRIVATE_KEY: { type: "text", value: appPrivateKey },
            GITHUB_WEBHOOK_SECRET: { type: "text", value: "webhook-secret" },
          },
          manifest: {
            mainModule: "webhooks/cloudflare.js",
            modules: Object.fromEntries(
              await Promise.all(
                relativeFilePathList
                  .filter((relativeFilePath) => relativeFilePath.endsWith(".js"))
                  .map(
                    async (relativeFilePath) =>
                      [
                        relativeFilePath,
                        {
                          contents: await readFile(new URL(relativeFilePath, distFileDirectoryUrl), "utf8"),
                          type: "esm",
                        },
                      ] as const,
                  ),
              ),
            ),
          },
          name: "coderabbit-linear-risk-score",
        },
      },
    ],
  });

  onTestFinished(async () => worker.dispose());

  return new URL("/api/github/webhooks", await worker.ready);
};

describe(extractCodeRabbitMergeRisk, () => {
  describe("Summary comment", () => {
    it("Extracts CodeRabbit Merge Risk (v2026-10)", () => {
      const actual = extractCodeRabbitMergeRisk(codeRabbitSummaryComment202610);

      expect(actual).toStrictEqual({
        explanation:
          "This retries failed webhook deliveries in sendWebhook. A retry can now send the same event twice if the receiver times out after accepting it.",
        gitCommitSha,
        level: "Moderate",
      });
    });

    it("Extracts CodeRabbit Merge Risk (v2026-11)", () => {
      const actual = extractCodeRabbitMergeRisk(codeRabbitSummaryComment202611);

      expect(actual).toStrictEqual({
        explanation:
          "This retries failed webhook deliveries in sendWebhook. A retry can now send the same event twice if the receiver times out after accepting it.",
        gitCommitSha,
        level: "Moderate",
      });
    });

    it("Extracts CodeRabbit Merge Risk (v2026-12)", () => {
      const actual = extractCodeRabbitMergeRisk(codeRabbitSummaryComment202612);

      expect(actual).toStrictEqual({
        explanation: "",
        gitCommitSha,
        level: "Moderate",
      });
    });

    it("Reads only the Merge Risk section", () => {
      const actual = extractCodeRabbitMergeRisk(
        `**Merge Risk:** **🔴 High**\n${createCodeRabbitSection(`**Merge Risk:** **⚪ Minimal**\n${mergeRiskCoverageText}`)}`,
      )?.level;

      expect(actual).toBe("Minimal");
    });

    it("Returns null without a Merge Risk section", () => {
      const actual = extractCodeRabbitMergeRisk(`**Merge Risk:** **🔴 High**\n${mergeRiskCoverageText}`);

      expect(actual).toBeNull();
    });
  });

  describe("Merge Risk label", () => {
    it("Parses an italic level", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(`**Merge Risk:** _🔴 High_\n${mergeRiskCoverageText}`),
      )?.level;

      expect(actual).toBe("High");
    });

    it("Parses a lowercase label", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(`**merge risk:** **🔴 High**\n${mergeRiskCoverageText}`),
      )?.level;

      expect(actual).toBe("High");
    });

    it("Parses an HTML label", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(`<strong>Merge Risk:</strong> <strong>🔴 High</strong>\n${mergeRiskCoverageText}`),
      )?.level;

      expect(actual).toBe("High");
    });

    it("Parses the level from the label only", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(
          `**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}\n\nThe earlier Merge Risk: High no longer applies.`,
        ),
      )?.level;

      expect(actual).toBe("Low");
    });

    it("Throws when the level is missing", () => {
      expect(() =>
        extractCodeRabbitMergeRisk(
          createCodeRabbitSection(`Something CodeRabbit hasn’t written before.\n${mergeRiskCoverageText}`),
        ),
      ).toThrow("CodeRabbit’s Merge Risk level wasn’t found.");
    });

    it("Throws when the level is unknown", () => {
      expect(() =>
        extractCodeRabbitMergeRisk(createCodeRabbitSection(`**Merge Risk:** **🌶️ Spicy**\n${mergeRiskCoverageText}`)),
      ).toThrow(`CodeRabbit’s Merge Risk level "Spicy" isn’t one this action knows.`);
    });
  });

  describe("Explanation", () => {
    it("Strips Markdown but keeps code that looks like HTML", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(
          `**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}\n\nReturns \`Promise<void>\` instead of \`Promise<string>\`.`,
        ),
      )?.explanation;

      expect(actual).toBe("Returns Promise<void> instead of Promise<string>.");
    });

    it("Removes the path filters notice", () => {
      const actual = extractCodeRabbitMergeRisk(
        createCodeRabbitSection(
          `**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}\n\nPath filters excluded changed files. This rating applies only to the assessed changes.\n\nIt adds a retry.`,
        ),
      )?.explanation;

      expect(actual).toBe("It adds a retry.");
    });
  });

  describe("Coverage marker", () => {
    it("Throws when the Git commit SHA is missing", () => {
      expect(() => extractCodeRabbitMergeRisk(createCodeRabbitSection("**Merge Risk:** **🔴 High**"))).toThrow(
        "CodeRabbit’s Merge Risk Git commit SHA wasn’t found.",
      );
    });

    it("Throws when the Git commit SHA is short", () => {
      expect(() =>
        extractCodeRabbitMergeRisk(
          createCodeRabbitSection(
            `**Merge Risk:** **🔴 High**\n<!-- final_review_risk_coverage:{"coveredCommitId":"294f0"} -->`,
          ),
        ),
      ).toThrow("CodeRabbit’s Merge Risk Git commit SHA wasn’t found.");
    });
  });
});

describe(convertToLinearRiskScore, () => {
  it("Splits CodeRabbit Merge Risk paragraph into Linear Risk Score sentences", () => {
    const actual = convertToLinearRiskScore(
      { explanation: "It adds a retry. Behavior on .NET 8 is unchanged.", gitCommitSha, level: "Low" },
      defaultLinearRiskScoreLevels,
    ).explanations;

    expect(actual).toStrictEqual(["It adds a retry.", "Behavior on .NET 8 is unchanged."]);
  });

  it("Omits empty Linear Risk Score explanations", () => {
    const actual = convertToLinearRiskScore(
      { explanation: "", gitCommitSha, level: "Low" },
      defaultLinearRiskScoreLevels,
    ).explanations;

    expect(actual).toStrictEqual([]);
  });

  it("Truncates Linear Risk Score sentences", () => {
    const actual = convertToLinearRiskScore(
      { explanation: `Start ${"a".repeat(300)} end.`, gitCommitSha, level: "Low" },
      defaultLinearRiskScoreLevels,
    ).explanations;

    expect(actual).toStrictEqual([`Start ${"a".repeat(94)}…${"a".repeat(94)} end.`]);
  });

  it("Limits the number of Linear Risk Score explanations", () => {
    const sentenceList = Array.from({ length: 9 }, (_value, index) => `Sentence ${index + 1}.`);

    const actual = convertToLinearRiskScore(
      { explanation: sentenceList.join(" "), gitCommitSha, level: "Low" },
      defaultLinearRiskScoreLevels,
    ).explanations;

    expect(actual).toStrictEqual(sentenceList.slice(0, 8));
  });
});

describe("linearRiskScoreLevelSchema", () => {
  it("Tolerates variations in Linear Risk Score levels", () => {
    const actual = ["very-high", "Very High", "very_high"].map((level) => linearRiskScoreLevelSchema.parse(level));

    expect(actual).toStrictEqual([4, 4, 4]);
  });
});

describe("GitHub", () => {
  beforeEach(() => {
    github.reset();
  });

  afterAll(async () => github.close());

  describe("Shared", () => {
    it("Ensures the action and the app default to the same Linear Risk Score", async () => {
      await openPullRequest(codeRabbitSummaryComment202611);
      stubActionsEnv();
      stubAppEnv();

      for (const level of ["Minimal", "Low", "Moderate", "High", "Critical"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each level syncs before CodeRabbit’s next edit.
        await codeRabbit.rest.issues.updateComment({
          body: codeRabbitSummaryComment202611.replace("Moderate", level),
          comment_id: 1,
          owner: "octo",
          repo: "repo",
        });

        // oxlint-disable-next-line eslint/no-await-in-loop -- Each level syncs before CodeRabbit’s next edit.
        await main();

        // oxlint-disable-next-line eslint/no-await-in-loop -- Each level syncs before CodeRabbit’s next edit.
        await receiveGitHubWebhook(await webhookRequest());
      }

      const actual = vi.mocked(info).mock.calls;

      expect(actual).toStrictEqual(
        [
          "Posted Linear Risk Level 1 for CodeRabbit’s Minimal Merge Risk.",
          "Updated to Linear Risk Level 1 for CodeRabbit’s Low Merge Risk.",
          "Updated to Linear Risk Level 2 for CodeRabbit’s Moderate Merge Risk.",
          "Updated to Linear Risk Level 3 for CodeRabbit’s High Merge Risk.",
          "Updated to Linear Risk Level 4 for CodeRabbit’s Critical Merge Risk.",
        ].flatMap((message) => [[message], [message]]),
      );
    });

    it("Ensures the action and the app use a configured Linear Risk Score", async () => {
      await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
      stubActionsEnv({ "coderabbit-merge-risk-level-low": "very-high" });
      stubAppEnv({ CODERABBIT_MERGE_RISK_LEVEL_LOW: "very-high" });

      await main();
      await receiveGitHubWebhook(await webhookRequest());

      const actual = vi.mocked(info).mock.calls;

      expect(actual).toStrictEqual([
        ["Posted Linear Risk Level 4 for CodeRabbit’s Low Merge Risk."],
        ["Posted Linear Risk Level 4 for CodeRabbit’s Low Merge Risk."],
      ]);

      const comments = await otherComments();
      const expected =
        "Synced CodeRabbit’s Merge Risk (Low) to Linear’s [Risk Score](https://linear.review/octo/repo/pull/1) (Very high).";

      expect(comments.map(({ body }) => body?.split("\n").at(-1))).toStrictEqual([expected, expected]);
    });

    it("Keeps the action’s and the app’s comments separate", async () => {
      await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
      stubActionsEnv();
      stubAppEnv();

      await main();
      await receiveGitHubWebhook(await webhookRequest());
      await main();
      await receiveGitHubWebhook(await webhookRequest());

      const actual = await otherComments();

      expect(actual).toStrictEqual([
        { body: createLinearRiskScoreComment(1), login: "github-actions[bot]" },
        { body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" },
      ]);
    });

    describe(run, () => {
      it("Skips unrelated GitHub comments", async () => {
        await openPullRequest("Currently processing new changes in this PR.");
        await runAsAction({ issue: { number: 1 } });
        await runAsAction({ comment: { id: 1, user: null } });
        await runAsAction();

        const actual = vi.mocked(info).mock.calls;

        expect(actual).toStrictEqual([
          ["The comment isn’t on a pull request. Skipping."],
          ["The comment isn’t from CodeRabbit. Skipping."],
          ["CodeRabbit’s comment has no Merge Risk section. Skipping."],
        ]);
      });

      it("Keeps CodeRabbit’s text from ending the HTML comment early", async () => {
        await openPullRequest(
          createCodeRabbitSection(
            `**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}\n\nA retry now writes --> into the page.`,
          ),
        );

        await runAsAction();

        const actual = await otherComments();

        expect(actual).toStrictEqual([
          {
            body: `<!-- linear:extension {"plugins":[{"explanations":["A retry now writes --\\u003E into the page."],"level":1,"plugin":"riskScore","sha":"${gitCommitSha}"}],"version":1} -->\n${linearRiskScoreTexts[1]}`,
            login: "github-actions[bot]",
          },
        ]);
      });

      describe("Linear Risk Score extension comment", () => {
        it("Finds a comment not on the first page", async () => {
          await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
          await Promise.all(
            Array.from({ length: 100 }, async (_value, index) =>
              octo.rest.issues.createComment({
                body: `Comment ${index + 1}`,
                issue_number: 1,
                owner: "octo",
                repo: "repo",
              }),
            ),
          );
          await githubActions.rest.issues.createComment({
            body: createLinearRiskScoreComment(1),
            issue_number: 1,
            owner: "octo",
            repo: "repo",
          });

          await runAsAction();

          expect(info).toHaveBeenCalledExactlyOnceWith(
            "Linear Risk Level 1 for CodeRabbit’s Low Merge Risk was already posted.",
          );
        });

        it("Ignores a 3rd party comment", async () => {
          await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
          await octo.rest.issues.createComment({
            body: createLinearRiskScoreComment(1),
            issue_number: 1,
            owner: "octo",
            repo: "repo",
          });

          await runAsAction();

          expect(info).toHaveBeenCalledExactlyOnceWith("Posted Linear Risk Level 1 for CodeRabbit’s Low Merge Risk.");
        });

        it("Ignores a quoted comment", async () => {
          await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
          await githubActions.rest.issues.createComment({
            body: `> ${createLinearRiskScoreComment(1)}`,
            issue_number: 1,
            owner: "octo",
            repo: "repo",
          });

          await runAsAction();

          expect(info).toHaveBeenCalledExactlyOnceWith("Posted Linear Risk Level 1 for CodeRabbit’s Low Merge Risk.");
        });

        it("Ignores a 3rd party’s Linear Plugin Extension", async () => {
          await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
          await githubActions.rest.issues.createComment({
            body: `<!-- linear:extension {"plugins":[{"plugin":"other"}],"version":1} -->`,
            issue_number: 1,
            owner: "octo",
            repo: "repo",
          });

          await runAsAction();

          expect(info).toHaveBeenCalledExactlyOnceWith("Posted Linear Risk Level 1 for CodeRabbit’s Low Merge Risk.");
        });
      });

      it("Skips a CodeRabbit Merge Risk comment that hasn’t changed", async () => {
        await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
        await githubActions.rest.issues.createComment({
          body: createLinearRiskScoreComment(1),
          issue_number: 1,
          owner: "octo",
          repo: "repo",
        });

        await runAsAction();

        expect(info).toHaveBeenCalledExactlyOnceWith(
          "Linear Risk Level 1 for CodeRabbit’s Low Merge Risk was already posted.",
        );
      });

      it("Updates the Linear Risk Score comment when the CodeRabbit Merge Risk changes", async () => {
        await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
        await githubActions.rest.issues.createComment({
          body: createLinearRiskScoreComment(2),
          issue_number: 1,
          owner: "octo",
          repo: "repo",
        });

        await runAsAction();

        const actual = await otherComments();

        expect(actual).toStrictEqual([{ body: createLinearRiskScoreComment(1), login: "github-actions[bot]" }]);
      });

      it.each([
        ["v2026-10", codeRabbitSummaryComment202610, linearRiskScoreComment202610],
        ["v2026-11", codeRabbitSummaryComment202611, linearRiskScoreComment202611],
        ["v2026-12", codeRabbitSummaryComment202612, linearRiskScoreComment202612],
      ])(
        "Posts a visible comment for each CodeRabbit Risk Score assessment (%s)",
        async (_version, summaryComment, expected) => {
          await openPullRequest(summaryComment);
          await runAsAction();
          const actual = await otherComments();

          expect(actual).toStrictEqual([{ body: expected.trimEnd(), login: "github-actions[bot]" }]);
        },
      );
    });
  });

  describe("GitHub Action", () => {
    it("Fails with inputs or an event it can’t use", async () => {
      stubActionsEnv({ "coderabbit-merge-risk-level-low": "medium", "github-token": "" });
      vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
      const consoleError = vi.spyOn(console, "error").mockReturnValue();

      await main();

      expect(setFailed).toHaveBeenCalledExactlyOnceWith("Error: Invalid environment variables");
      expect(consoleError).toHaveBeenCalledWith("❌ Invalid environment variables:", [
        expect.objectContaining({ path: ["GITHUB_EVENT_NAME"] }),
        expect.objectContaining({ path: ["INPUT_CODERABBIT-MERGE-RISK-LEVEL-LOW"] }),
        expect.objectContaining({ path: ["INPUT_GITHUB-TOKEN"] }),
      ]);
    });

    it("Fails when the CodeRabbit comment isn’t found", async () => {
      stubActionsEnv();

      await main();

      expect(setFailed).toHaveBeenCalledExactlyOnceWith("HttpError: Not Found - https://emulate.dev/github");
    });
  });

  describe("GitHub App", () => {
    it("Fails when the request isn’t signed with the GitHub webhook secret", async () => {
      stubAppEnv();
      vi.spyOn(console, "error").mockReturnValue();

      const response = await receiveGitHubWebhook(await webhookRequest({ secret: "someone-else’s-secret" }));
      const actual = { body: await response.json(), status: response.status };

      expect(actual).toStrictEqual({
        body: { error: "Error: [@octokit/webhooks] signature does not match event payload and secret" },
        status: 400,
      });
    });

    it("Ignores a deleted comment", async () => {
      await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
      await codeRabbit.rest.issues.deleteComment({ comment_id: 1, owner: "octo", repo: "repo" });
      stubAppEnv();

      const response = await receiveGitHubWebhook(await webhookRequest({ payload: { action: "deleted" } }));
      const actual = { comments: await otherComments(), status: response.status };

      expect(actual).toStrictEqual({ comments: [], status: 200 });
    });

    it("Fails when the CodeRabbit comment isn’t found", async () => {
      stubAppEnv();
      vi.spyOn(console, "error").mockReturnValue();

      const response = await receiveGitHubWebhook(await webhookRequest());
      const actual = { body: await response.json(), status: response.status };

      expect(actual).toStrictEqual({
        body: { error: "HttpError: Not Found - https://emulate.dev/github" },
        status: 404,
      });
    });

    describe("Cloudflare", () => {
      it("Syncs a comment", async () => {
        await openPullRequest(createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`));
        const url = await startCloudflareWorker();

        await fetch(await webhookRequest({ url }));
        const actual = await otherComments();

        expect(actual).toStrictEqual([
          { body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" },
        ]);
      });

      it("Syncs a super long comment", async () => {
        const mergeRisk = createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`);
        await openPullRequest(`${mergeRisk}\n${"Lorem ipsum ".repeat(3000)}`);
        const url = await startCloudflareWorker();

        await fetch(await webhookRequest({ url }));
        const actual = await otherComments();

        expect(actual).toStrictEqual([
          { body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" },
        ]);
      });
    });

    describe("Vercel", () => {
      const lowRisk = createCodeRabbitSection(`**Merge Risk:** **🔵 Low**\n${mergeRiskCoverageText}`);

      it("Uses the private key without a connector", async () => {
        await openPullRequest(lowRisk);
        stubAppEnv();

        await vercelHandler.fetch(await webhookRequest());
        const actual = await otherComments();

        expect(actual).toStrictEqual([
          { body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" },
        ]);
      });

      it("Syncs with Vercel Connect", async () => {
        await openPullRequest(lowRisk);
        await stubVercelConnect();

        const response = await vercelHandler.fetch(await webhookRequest());
        const actual = { comments: await otherComments(), status: response.status };

        expect(actual).toStrictEqual({
          comments: [{ body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" }],
          status: 200,
        });
      });

      it("Doesn’t post again with Vercel Connect", async () => {
        await openPullRequest(lowRisk);
        await stubVercelConnect();

        await vercelHandler.fetch(await webhookRequest());
        await vercelHandler.fetch(await webhookRequest());
        const actual = await otherComments();

        expect(actual).toStrictEqual([
          { body: createLinearRiskScoreComment(1), login: "coderabbit-linear-risk-score[bot]" },
        ]);
      });

      it("Rejects a request that Vercel Connect didn’t sign", async () => {
        await openPullRequest(lowRisk);
        await stubVercelConnect();
        vi.mocked(createConnectWebhookVerifier).mockReturnValue(
          vi.fn<() => Promise<true>>().mockRejectedValue(new Error("Missing Authorization bearer token")),
        );

        const response = await vercelHandler.fetch(await webhookRequest());
        const actual = { comments: await otherComments(), status: response.status };

        expect(actual).toStrictEqual({ comments: [], status: 401 });
        expect(createConnectWebhookVerifier).toHaveBeenCalledWith({ connector: "github/coderabbit-linear-risk-score" });
        expect(getToken).not.toHaveBeenCalled();
      });
    });
  });
});
