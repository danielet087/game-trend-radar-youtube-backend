// The whole Worker in Cloudflare's own runtime, set up from the real wrangler.jsonc. Every request it sends goes to
// the make-believe YouTube; nothing leaves the machine. Takes up to a minute: it waits for the Worker's own clock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness } from 'wrangler';
import { FakeYouTube, HOUR, channel, video } from '../fake-youtube.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const wait = async (what, ready, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 250))) {
    const value = await ready();
    if (value) return value;
  }
  assert.fail(`waited ${seconds} s for ${what}`);
};

test('from the clock to the page, and nothing is lost when Cloudflare moves it', { timeout: 120_000 }, async (t) => {
  const listed = Array.from({ length: 12 }, (_, n) => channel(n)), youtube = new FakeYouTube({ now: Date.now, listed }), ours = globalThis.fetch;
  const server = createTestHarness({ root, workers: [
    { configPath: 'wrangler.jsonc', secrets: { YOUTUBE_API_KEY: 'a-test-key' }, bindingOverrides: { SITE: 'site' } },
    { config: { name: 'site', main: 'test/runtime/site.mjs', compatibility_date: '2026-12-01' } },
  ] });
  await server.listen();
  globalThis.fetch = youtube.fetch;
  t.after(async () => { globalThis.fetch = ours; await server.close(); });
  const get = async (path) => (await server.fetch(path)).json();

  const page = await server.fetch('/');
  assert.match(await page.text(), /<title>現在誰在 YouTube 開台/);
  assert.match(page.headers.get('Content-Security-Policy'), /default-src 'none'/);
  assert.equal((await server.fetch('/nothing-here')).status, 404);
  assert.deepEqual((await get('/status')).problems, ['正要開始收，等 1 分鐘']);
  // Opening the page has started the clock; Cloudflare's timer changes nothing about that.
  await server.getWorker().scheduled({ cron: '*/5 * * * *', scheduledTime: new Date() });
  const asked = await wait('the first minute', () => youtube.subscriptions.get(channel(1)), 15);
  const callback = new URL(asked['hub.callback']);
  assert.equal(callback.origin, 'https://game-trend-radar-youtube-backend.gametrend.workers.dev');
  const confirmed = await server.fetch(`${callback.pathname}?${youtube.confirmation(channel(1))}`);
  assert.deepEqual([confirmed.status, await confirmed.text()], [200, `yes-${channel(1)}`]);
  assert.equal((await server.fetch(`/push/guess?${youtube.confirmation(channel(1))}`)).status, 404);

  const id = youtube.put(video(1), { channel: channel(1), title: '【酒鬼女神】首玩', start: Date.now() - 5000, end: Date.now() + HOUR, viewers: 321 });
  const { body, signature } = youtube.notice(id);
  const tell = (path, given) => server.fetch(path, { method: 'POST', body, headers: { 'X-Hub-Signature': given } });
  assert.equal((await tell(callback.pathname, 'sha1=0000000000000000000000000000000000000000')).status, 204);
  const inbox = await server.getWorker().getDurableObjectStorage('Radar', { name: 'radar' });
  const pushes = async () => (await inbox.exec("SELECT id FROM inbox WHERE kind = 'push'")).length;
  assert.equal(await pushes(), 0, 'a forged notice is dropped');
  assert.equal((await tell(callback.pathname, signature)).status, 204);
  assert.equal(await pushes(), 1);
  assert.equal((await server.fetch(callback.pathname, { method: 'POST', body: 'x'.repeat(100_001) })).status, 413);

  await wait('the next minute', async () => (await get('/status')).today?.pushes, 75);
  const { games: [game] } = await wait('the stream', async () => { const live = await get('/live'); return live.games.length && live; }, 45);
  assert.deepEqual([game.title, game.release, game.streams.map((stream) => [stream.id, stream.viewers])], ['酒鬼女神的酒詭', '2026-12-22', [[id, 321]]]);

  assert.deepEqual(await inbox.exec("SELECT json_extract(value, '$.title') AS title FROM streams"), [{ title: '【酒鬼女神】首玩' }]);

  await server.getWorker().evictDurableObject('Radar', { name: 'radar' });
  assert.equal((await get('/live')).games[0].streams[0].id, id);
  const status = await get('/status');
  assert.deepEqual([status.problems, status.fault, status.channels, status.leased, status.today.live], [[], null, 12, 1, 1]);

  const calls = youtube.asked.filter(({ host }) => host === 'www.googleapis.com');
  assert.ok(calls.length && calls.every(({ key, query }) => key === 'a-test-key' && !String(query).includes(key)), 'the key travels in a header only');
  assert.ok(!JSON.stringify(status).includes('a-test-key'));
  assert.deepEqual([...new Set(youtube.asked.map(({ host }) => host))].sort(), ['pubsubhubbub.appspot.com', 'raw.githubusercontent.com', 'www.googleapis.com']);
});
