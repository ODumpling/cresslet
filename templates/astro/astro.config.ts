import { defineConfig, passthroughImageService } from "astro/config";
import { cresslet } from "cresslet/vite";
import adapter from "./adapter/index.mjs";

export default defineConfig({
  output: "server", // every page renders in the app's sandbox, on request
  adapter: adapter(),
  server: { port: 3000 },
  image: { service: passthroughImageService() }, // sharp is native code: it can't run in the sandbox
  // cresslet(): db, kv, files, secrets for server code under `astro dev` (local data in .cresslet/dev/)
  vite: { plugins: [cresslet()] },
});
