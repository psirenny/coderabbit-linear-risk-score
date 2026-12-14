import { defineConfig } from "tsdown";

// eslint-disable-next-line import/no-default-export
export default defineConfig({
  // GitHub runs an action’s JavaScript without installing its dependencies, so the bundle includes all of them, and
  // the build fails if the bundle would import anything but Node.js itself.
  deps: { alwaysBundle: [/./u], onlyBundle: false, onlyImport: [] },
  // The action runs main.js and the GitHub App runs cloudflare.js or vercel.js. Each imports the code they share from
  // src.js.
  entry: ["src/main.ts", "src/webhooks/cloudflare.ts", "src/webhooks/vercel.ts"],
  format: "esm",
  // The bundles are committed, so the shared one keeps its file name from build to build.
  hash: false,
  outDir: "dist",
  outExtensions: () => ({ js: ".js" }),
  // The Markdown parser’s table of HTML entities includes invisible spaces, such as the one &NegativeThinSpace; stands
  // for. Renovate warns about invisible characters in every file it commits, so the bundles escape anything non-ASCII.
  outputOptions: { charset: "ascii" },
  platform: "node",
  target: "node24",
});
