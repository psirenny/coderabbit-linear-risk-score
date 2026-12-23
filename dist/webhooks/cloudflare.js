import { receiveGitHubWebhook } from "../src.js";
// src/webhooks/cloudflare.ts
/* v8 ignore file */
const handler = { fetch: receiveGitHubWebhook };
export { handler as default };
