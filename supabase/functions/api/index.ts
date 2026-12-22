// Threshold by Deorhi: the backend, as one Supabase Edge Function.
// Routes live under /api/... . Members authenticate with our own session
// token (header x-session); the team view with an admin key (header x-admin-key).
// The member's personal Airmeet link is only ever handed out by /enter, and
// only while a session is open.
import { clock, CORS, HttpError, json, routes, settings } from './core.ts';
import './member.ts';
import './demo.ts';
import './admin.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(functions\/v1\/)?api/, '') || '/';
  try {
    const cfg = await settings();
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    for (const [method, pattern, h] of routes) {
      const m = pattern.exec(path);
      if (m && method === req.method) return json(await h({ req, body, url, cfg, now: clock(req, cfg) }, m.slice(1)));
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code }, e.status);
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
});
