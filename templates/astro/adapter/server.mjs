// The server Cresslet runs: Astro's app behind a fetch handler.
import { createApp } from "astro/app/entrypoint";

const app = createApp();

export default {
  /** @param {Request} req */
  fetch: (req) => app.render(req, { addCookieHeader: true }),
};
