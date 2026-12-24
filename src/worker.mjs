// The address YouTube sends its notices to, the page's data, and the clock. The collecting itself is in collector.mjs.
import { DurableObject } from 'cloudflare:workers';
import { Collector } from './collector.mjs';

const MINUTE = 60_000;
const SITE = 'https://radar.gametrend.workers.dev/game-trend-radar/data/';

/** The one place that holds the data: a small database of its own, apart from the radar's. */
export class Radar extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.collector = new Collector({ sql: ctx.storage.sql, key: env.YOUTUBE_API_KEY, url: env.PUBLIC_URL,
      fetch: (...request) => fetch(...request),
      site: async (path) => {
        const response = await env.SITE.fetch(SITE + path);
        if (!response.ok) throw new Error(`site ${response.status} ${path}`);
        return response;
      } });
  }

  /** Starts the clock, or starts it again if it ever stopped. Cloudflare's own timer asks for it, and so does whoever opens the page. */
  async wake() { if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now()); }

  async alarm() {
    // The next minute is set first, so that nothing that goes wrong in this one can stop the clock.
    await this.ctx.storage.setAlarm((Math.floor(Date.now() / MINUTE) + 1) * MINUTE);
    await this.collector.tick().catch((error) => console.error('tick', error?.stack));
  }

  /** Only the hub was told the path, so a request to any other one is turned away unread. */
  confirm(path, query) { return path === this.collector.secret.path ? this.collector.confirm(new URLSearchParams(query)) : null; }
  notice(path, body, signature) { return path === this.collector.secret.path && this.collector.notice(body, signature); }
  live() { return this.collector.live(); }
  async report() { await this.wake(); return this.collector.report(); }
}

const json = (value) => Response.json(value, { headers: { 'Cache-Control': 'public, max-age=30', 'X-Content-Type-Options': 'nosniff' } });

export default {
  async scheduled(event, env) { await radar(env).wake(); },

  async fetch(request, env) {
    const { pathname, search } = new URL(request.url), [, area, path] = pathname.split('/'), read = request.method === 'GET';
    if (area === 'push' && read) {
      const challenge = await radar(env).confirm(path, search);
      return new Response(challenge, { status: challenge === null ? 404 : 200, headers: { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' } });
    }
    if (area === 'push' && request.method === 'POST') {
      if (Number(request.headers.get('Content-Length')) > 100_000) return new Response(null, { status: 413 });
      await radar(env).notice(path, await request.arrayBuffer(), request.headers.get('X-Hub-Signature'));
      return new Response(null, { status: 204 });  // the same answer for a forged notice, which learns nothing from it
    }
    if (pathname === '/live' && read) return json(await radar(env).live());
    if (pathname === '/status' && read) return json(await radar(env).report());
    return new Response('Not found', { status: 404 });
  },
};

const radar = (env) => env.RADAR.get(env.RADAR.idFromName('radar'), { locationHint: 'apac' });
