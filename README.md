<!-- markdownlint-disable MD033 MD041 -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo-dark.svg">
    <img src="logo-light.svg" alt="CodeRabbit to Linear" height="86">
  </picture>
</p>

<h4 align="center">CodeRabbit → Linear Risk Score</h4>

<p align="center">
  <a href="https://github.com/psirenny/coderabbit-linear-risk-score/actions/workflows/ci.yaml"><img src="https://github.com/psirenny/coderabbit-linear-risk-score/actions/workflows/ci.yaml/badge.svg" alt="CI"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="risk-score-dark.svg">
    <img src="risk-score-light.svg" alt="CodeRabbit Merge Risk becomes Linear Risk Score, shown in five examples that take turns: Critical becomes Very high, High stays High, Moderate becomes Typical, and Low and Minimal both become Low. CodeRabbit’s explanation becomes one bullet point per sentence.">
  </picture>
</p>
<!-- markdownlint-enable MD033 MD041 -->

## About

Sync CodeRabbit [Merge Risks](https://docs.coderabbit.ai/pr-reviews/merge-risk) to Linear Review
[Risk Scores](https://linear.app/docs/reviews#risk-score).

## Usage

### GitHub Action

**.github/workflows/coderabbit-merge-risk.yaml**

```yaml
name: CodeRabbit Merge Risk
on:
  issue_comment:
    types:
      - created
      - edited
concurrency:
  group: ${{ github.workflow }}-${{ github.event.issue.number }}-${{ github.event.comment.user.login }}
permissions: {}
jobs:
  sync-linear-merge-risk:
    if: contains(github.event.comment.body, 'final_review_risk_start')
    name: Sync Linear Risk Score
    runs-on: ubuntu-slim
    permissions:
      pull-requests: write
    steps:
      - name: Sync CodeRabbit Merge Risk to Linear Risk Score
        uses: psirenny/coderabbit-linear-risk-score@v1
```

### GitHub App

Register a GitHub App with:

- **Webhook URL**: `https://<your-domain>/api/github/webhooks`
- **Repository permissions**: Issues read-only, Pull requests read and write
- **Events**: Issue comment

Deploy it to Cloudflare or Vercel with these environment variables:

- `GITHUB_APP_CLIENT_ID`
- `GITHUB_APP_PRIVATE_KEY`
- `GITHUB_WEBHOOK_SECRET`

Don’t install the app on a repository that also runs the action, or it’ll sync two Linear Risk Scores.

#### Cloudflare

```shell
pnpm add github:psirenny/coderabbit-linear-risk-score#v1
```

**src/index.js**

```js
export { default } from "coderabbit-linear-risk-score/cloudflare";
```

Turn on the `nodejs_compat` compatibility flag, and set the compatibility date to 2025-04-01 or later so the worker can
read its environment variables.

#### Vercel

```shell
pnpm add github:psirenny/coderabbit-linear-risk-score#v1
```

**api/github/webhooks.js**

```js
export { default } from "coderabbit-linear-risk-score/vercel";
```

Use Node.js 24.

To use [Vercel Connect](https://vercel.com/docs/connect) instead of a private key and webhook secret, create a GitHub
connector:

```shell
vercel connect create github \
  --name coderabbit-linear-risk-score \
  --triggers \
  --trigger-event issue_comment \
  --trigger-path /api/github/webhooks
```

Then set `GITHUB_CONNECTOR` to the connector’s UID, such as `github/coderabbit-linear-risk-score`.
