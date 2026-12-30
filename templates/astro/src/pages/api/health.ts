import type { APIRoute } from "astro";
import { app } from "cresslet";

export const GET: APIRoute = () => Response.json({ ok: true, app: app.name });
