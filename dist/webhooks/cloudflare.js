/* v8 ignore file */
import { receiveGitHubWebhook } from "../src.js";
// src/webhooks/cloudflare.ts
const handler = { fetch: receiveGitHubWebhook };
export { handler as default };
