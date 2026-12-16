import process from "node:process";

import { error as logError } from "@actions/core";
import { getOctokit } from "@actions/github";
import { createEventHandler, type EmitterWebhookEvent } from "@octokit/webhooks";
import { createEnv } from "@t3-oss/env-core";
import { getConnectorMetadata, getToken } from "@vercel/connect";
import { createConnectWebhookVerifier } from "@vercel/connect/chat";
import { z } from "zod";

import { receiveGitHubWebhook, registerGitHubAppEvents } from "../index.ts";

/** Handle a webhook request that Vercel Connect forwarded from GitHub. */
const receiveVercelConnectWebhook = async (request: Request, connector: string): Promise<Response> => {
  const body = await request.text();

  try {
    const verify = createConnectWebhookVerifier({ connector });
    await verify(request, body);
  } catch (error) {
    logError(String(error));
    return new Response("Unauthorized", { status: 401 });
  }

  const webhooks = createEventHandler<{ octokit: ReturnType<typeof getOctokit> }>({
    transform: async (event) => ({
      ...event,
      octokit: getOctokit(await getToken(connector, { subject: { type: "app" } })),
    }),
  });

  registerGitHubAppEvents(webhooks, {
    getAuthor: async () => {
      const { vendor } = await getConnectorMetadata(connector);
      const { appSlug } = z.object({ appSlug: z.string() }).parse(vendor);
      return `${appSlug}[bot]`;
    },
  });

  const payload: unknown = JSON.parse(body);

  await webhooks.receive(
    z.custom<EmitterWebhookEvent>().parse({
      id: request.headers.get("x-github-delivery"),
      name: request.headers.get("x-github-event"),
      payload,
    }),
  );

  return new Response("ok");
};

const handler = {
  fetch: async (request: Request): Promise<Response> => {
    const { GITHUB_CONNECTOR: connector } = createEnv({
      emptyStringAsUndefined: true,
      runtimeEnv: process.env,
      server: {
        GITHUB_CONNECTOR: z.string().optional(),
      },
    });

    return connector === undefined ? receiveGitHubWebhook(request) : receiveVercelConnectWebhook(request, connector);
  },
};

// eslint-disable-next-line import/no-default-export
export default handler;
