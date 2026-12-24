import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Collector, channelsOfList, chinese, likely, nextCheck } from '../src/collector.mjs';
import { DAY, FakeYouTube, HOUR, MINUTE, channel, video } from './fake-youtube.mjs';

const START = Date.parse('2026-12-24T14:00:00+08:00');
const GAME = { appid: 4150720, display_name: '酒鬼女神的酒詭', name_en: 'Pukey Goddess', release_start: '2026-12-22', followers: 900 };

/** The collector on a real SQLite, a clock that is set by hand, and the make-believe YouTube. */
function world({ listed = [channel(1)], games = [GAME], key = 'k', at = START } = {}) {
  const db = new DatabaseSync(':memory:'), clock = { now: at }, now = () => clock.now;
  const sql = { exec: (query, ...values) => { const s = db.prepare(query); return { toArray: () => s.all(...values), ...(/^\s*SELECT/i.test(query) ? {} : { done: s.run(...values) }) }; } };
  const youtube = new FakeYouTube({ now, listed, games });
  const make = () => new Collector({ sql, now, key, url: 'https://here.test', fetch: youtube.fetch, site: youtube.site });
  const it = { youtube, sql, clock, collector: make(),
    restart() { it.collector = make(); },
    async run(minutes) { for (let n = 0; n < minutes; n++) { await it.collector.tick(); clock.now += MINUTE; } },
    /** Lets the hub confirm everything that was asked for. */
    confirm() { for (const id of youtube.subscriptions.keys()) it.collector.confirm(youtube.confirmation(id)); },
    async tell(id) { const { body, signature } = youtube.notice(id); return it.collector.notice(body, signature); },
    stream: (id) => { const [row] = sql.exec('SELECT value FROM streams WHERE id = ?', id).toArray(); return row && JSON.parse(row.value); },
    viewers: (id) => sql.exec('SELECT at, viewers FROM rounds ORDER BY at').toArray().map((row) => JSON.parse(row.viewers)[id]).filter((n) => n !== undefined) };
  return it;
}

test('a stream is followed from the notice to the replay', async () => {
  const it = world(), { youtube, clock } = it;
  await it.run(2);
  assert.equal(youtube.subscriptions.get(channel(1))['hub.callback'], `https://here.test/push/${it.collector.secret.path}`);
  it.confirm();
  await it.run(6);

  const started = clock.now, id = youtube.put(video(1), { channel: channel(1), title: '【酒鬼女神的酒詭】首玩', start: started, end: started + 95 * MINUTE, viewers: 321 });
  clock.now += 20_000;
  assert.equal(await it.tell(id), true);
  await it.run(1);
  assert.equal(it.stream(id).state, 'live');
  assert.equal(it.stream(id).how, 'push');
  assert.deepEqual(it.collector.live().games.map(({ title, streams }) => [title, streams.map((s) => [s.id, s.viewers])]), [['酒鬼女神的酒詭', [[id, 321]]]]);

  await it.run(110);
  const over = it.stream(id);
  assert.equal(over.state, 'ended');
  assert.equal(over.ended, started + 95 * MINUTE);
  assert.ok(it.viewers(id).length >= 9 && it.viewers(id).length <= 11, `read about every 10 minutes: ${it.viewers(id).length}`);
  assert.deepEqual(it.collector.live().games, []);
  const { today } = it.collector.report();
  assert.deepEqual([today.live, today.over, today.told, today.missed], [1, 1, 1, undefined]);
  assert.deepEqual(today.delays, { push: [1, 0, 0, 0, 0, 0, 0, 0, 0] });

  youtube.videos.get(id).views = 7000;
  await it.run(DAY / MINUTE);
  assert.equal(it.stream(id).views, 7000);
  assert.equal(it.collector.open.has(id), false);

  const before = it.stream(id), day = it.collector.day.over;
  await it.tell(id);  // its title was changed afterwards
  await it.run(3);
  assert.deepEqual([it.stream(id), it.collector.day.over], [before, day], 'counted once only');
});

test('a lost notice is made up for by reading the channel, and counted', async () => {
  const it = world();
  await it.run(2); it.confirm(); await it.run(30);
  const id = it.youtube.put(video(1), { channel: channel(1), title: '晚安電台', start: it.clock.now, end: it.clock.now + 3 * HOUR });
  await it.run(200);
  assert.equal(it.stream(id).how, 'sweep');
  assert.ok(it.stream(id).seenLive, 'seen while live');
  assert.equal(it.collector.report().today.told, undefined);
});

test('a scheduled stream is asked about from its time on', async () => {
  const it = world();
  await it.run(2); it.confirm(); await it.run(3);
  const scheduled = it.clock.now + 90 * MINUTE;
  const id = it.youtube.put(video(1), { channel: channel(1), title: '待機室', scheduled, start: scheduled + 4 * MINUTE, end: scheduled + 2 * HOUR });
  await it.tell(id);
  await it.run(100);
  assert.equal(it.stream(id).how, 'timer');
  assert.ok(it.stream(id).seenLive - (scheduled + 4 * MINUTE) <= 2 * MINUTE, 'noticed within two minutes without a notice');
});

test('a stream without a set time is waited for, less and less often', async () => {
  const it = world(), { youtube, clock } = it;
  await it.run(2); it.confirm(); await it.run(3);
  const start = clock.now + 10 * HOUR, id = youtube.put(video(1), { channel: channel(1), title: '隨時會開', scheduled: null, start, end: start + 3 * HOUR });
  await it.tell(id);
  await it.run(10 * 60);
  assert.equal(it.stream(id).state, 'upcoming');
  assert.ok(it.collector.open.get(id).looks < 60, `${it.collector.open.get(id).looks} looks in 10 hours`);
  await it.run(60);
  assert.equal(it.stream(id).state, 'live');
});

test('a notice that is ahead of the API: the start is still noticed', async () => {
  const it = world();
  await it.run(2); it.confirm(); await it.run(3);
  const start = it.clock.now + 90_000, id = it.youtube.put(video(1), { channel: channel(1), title: '提早開', scheduled: it.clock.now + 5 * HOUR, start, end: start + HOUR });
  await it.tell(id);
  await it.run(4);
  assert.deepEqual([it.stream(id).state, it.stream(id).how], ['live', 'push']);
});

test('the first reading of a channel takes in its last streams without following them', async () => {
  const it = world({ listed: [channel(1), channel(2)] }), { youtube, clock } = it;
  youtube.closed.add(channel(2));
  for (let n = 0; n < 8; n++) youtube.put(video(n), { channel: channel(1), title: `第${n}天`, made: clock.now - (n + 2) * DAY, start: clock.now - (n + 2) * DAY, end: clock.now - (n + 2) * DAY + HOUR });
  await it.run(30);
  assert.equal(it.sql.exec('SELECT * FROM streams').toArray().length, 8);
  assert.equal(it.collector.open.size, 0);
  assert.equal(it.collector.channels.get(channel(1)).starts.length, 8, 'the hours it usually starts at are known at once');
  assert.ok(youtube.asked.filter(({ query }) => query.get('playlistId') === `UU${channel(2).slice(2)}`).length <= 3, 'a closed channel is not asked again and again');
  assert.equal(it.collector.report().error, null);
});

test('searching for a game finds a channel nobody listed, which is told on from then on', async () => {
  const it = world({ at: Date.parse('2026-12-24T17:00:00+08:00') }), { youtube, clock } = it, start = clock.now;
  const searches = () => youtube.asked.filter(({ method }) => method === 'search').length;
  const good = youtube.put(video(1), { channel: channel(7), title: '酒鬼女神的酒詭 & 新手上路', start, end: start + 3 * HOUR });
  const japanese = youtube.put(video(2), { channel: channel(8), title: 'Pukey Goddess やってみる', start, end: start + 3 * HOUR });
  const news = youtube.put(video(3), { channel: channel(9), title: '24小時新聞直播', category: '25', start, end: start + 30 * DAY });
  await it.run(12);
  assert.equal(searches(), 2, 'at once on the very first day: the game, and the most watched');
  assert.ok(youtube.asked.some(({ method, query }) => method === 'search' && query.get('q')?.includes('酒鬼女神的酒詭')));
  assert.equal(it.stream(good).title, '酒鬼女神的酒詭 & 新手上路');
  assert.deepEqual([...it.collector.channels.keys()].sort(), [channel(1), channel(7)].sort());
  assert.equal(it.stream(japanese), undefined);
  assert.equal(it.stream(news), undefined);
  assert.ok(youtube.subscriptions.has(channel(7)), 'YouTube is asked to tell us of its next start');
  assert.equal(it.collector.report().today.search[youtube.asked.find(({ query }) => query.get('q'))?.query.get('q').startsWith('"') ? 'any' : 'one'].named >= 1, true);
  await it.run(167);
  assert.equal(searches(), 2, 'until 19:59');
  await it.run(5);
  assert.equal(searches(), 4, 'and again at 20:00');
});

test('no more is asked of YouTube and of Cloudflare than the free allowance', async () => {
  const listed = Array.from({ length: 900 }, (_, n) => channel(n)), games = Array.from({ length: 60 }, (_, n) => ({ appid: n + 1, display_name: `第${n}號遊戲機`, release_start: '2026-12-23', followers: n }));
  const it = world({ listed, games, at: Date.parse('2026-12-24T16:00:00+08:00') }), { youtube, clock } = it;
  for (let n = 0; n < 900; n++) youtube.put(video(n), { channel: listed[n], title: `【第${n % 60}號遊戲機】`, start: clock.now + (n % 700) * MINUTE, end: clock.now + ((n % 700) + 300) * MINUTE, made: clock.now });
  let before = 0;
  for (let minute = 0; minute < 1440; minute++) {
    await it.run(1);
    assert.ok(youtube.asked.length - before <= 50, `${youtube.asked.length - before} requests in one minute`);
    before = youtube.asked.length;
    if (minute % 10 === 0) it.confirm();
  }
  const count = (method) => youtube.asked.filter((one) => one.method === method).length;
  assert.ok(count('videos') + count('playlistItems') <= 9_900, `${count('videos') + count('playlistItems')} units`);
  assert.ok(count('search') <= 100 && count('search') >= 75, `${count('search')} searches`);
  assert.equal(it.collector.report().today.faults, undefined);
});

test('out of quota: it rests until the next day in California, and says so', async () => {
  const it = world(), { youtube, clock } = it;
  await it.run(5);
  youtube.broken = { status: 403, code: 403, errors: [{ reason: 'quotaExceeded' }] };
  await it.run(12);
  assert.deepEqual(it.collector.report().problems, ['YouTube 沒有給這個 Google 專案額度，可能是太久沒用被收回了'], 'refused with hardly anything used');
  it.collector.day.units = 9000;
  const asked = youtube.asked.length;
  await it.run(100);
  assert.ok(youtube.asked.length - asked < 5, 'hardly anything is asked while it rests');
  assert.deepEqual(it.collector.report().problems, ['YouTube 今天的額度用完了，台灣時間 16:00 恢復']);
  youtube.broken = null;
  clock.now = Date.parse('2026-12-24T16:01:00+08:00');
  await it.run(3);
  assert.deepEqual(it.collector.report().problems, []);
  assert.ok(it.collector.report().past.length === 1 && it.collector.report().today.units > 0);
});

test('a wrong key is tried again every other minute; the reason is told, the key is not', async () => {
  const it = world({ key: 'very-secret' }), { youtube } = it;
  await it.run(5);
  youtube.broken = { status: 400, code: 400, errors: [{ reason: 'badRequest' }], details: [{ reason: 'API_KEY_INVALID' }] };
  await it.run(12);
  const report = it.collector.report();
  assert.deepEqual(report.problems, ['YouTube 不收這把鑰匙：YouTube 400 badRequest API_KEY_INVALID']);
  assert.ok(!JSON.stringify(report).includes('very-secret'));
  assert.ok(!youtube.asked.some(({ query }) => String(query).includes('very-secret')), 'the key is in no address');
  const asked = youtube.asked.length;
  await it.run(20);
  assert.ok(youtube.asked.length - asked <= 14, `${youtube.asked.length - asked} requests in 20 minutes`);
  youtube.broken = null;
  await it.run(11);
  assert.deepEqual(it.collector.report().problems, []);
});

test('without a key nothing is asked and the page says what is missing', async () => {
  const it = world({ key: '' });
  await it.run(3);
  assert.equal(it.youtube.asked.length, 0);
  assert.deepEqual(it.collector.report().problems, ['還沒有放 YouTube 鑰匙（YOUTUBE_API_KEY）']);
  assert.deepEqual(it.collector.live().games, []);
});

test('one broken part does not stop the others, and a restart forgets nothing', async () => {
  const it = world(), { youtube } = it, site = youtube.site;
  youtube.site = async () => { throw new Error('site 503'); };
  it.restart();
  it.collector.site = (path) => youtube.site(path);
  await it.run(2); it.confirm(); await it.run(2);
  assert.deepEqual([it.collector.report().fault.step, it.collector.report().today.faults], ['readNames', 1]);
  const id = youtube.put(video(1), { channel: channel(1), title: '【酒鬼女神】', start: it.clock.now, end: it.clock.now + HOUR });
  await it.tell(id);
  await it.run(1);
  assert.equal(it.stream(id).state, 'live');
  assert.deepEqual(it.collector.live().others.map((one) => one.id), [id], 'without names it is still listed');
  youtube.site = site;
  it.restart();
  it.collector.site = (path) => youtube.site(path);
  assert.equal(it.collector.open.get(id).state, 'live');
  await it.run(70);
  assert.equal(it.stream(id).state, 'ended');
  assert.equal(it.collector.label('【酒鬼女神】'), 'steam:4150720', 'the names came an hour later');
});

test('a forged notice and a confirmation for a channel we never asked for are refused', async () => {
  const it = world(), { youtube } = it;
  await it.run(2);
  const id = youtube.put(video(1), { channel: channel(1), start: it.clock.now }), { body, signature } = youtube.notice(id);
  assert.equal(await it.collector.notice(Buffer.from(String(body).replace(id, video(2))), signature), false);
  assert.equal(await it.collector.notice(body, null), false);
  assert.equal(await it.collector.notice(body, 'sha1=nonsense'), false);
  const query = youtube.confirmation(channel(1));
  query.set('hub.topic', query.get('hub.topic').replace(channel(1), channel(2)));
  assert.equal(it.collector.confirm(query), null);
  assert.equal(it.sql.exec('SELECT * FROM inbox').toArray().length, 0);
});

test('after 30 days nothing of YouTube\'s is left', async () => {
  const it = world({ at: Date.parse('2026-12-24T19:58:00+08:00') }), { youtube, clock } = it;
  youtube.put(video(1), { channel: channel(1), title: '名單上的人', start: clock.now, end: clock.now + HOUR });
  youtube.put(video(2), { channel: channel(7), title: '酒鬼女神的酒詭', start: clock.now, end: clock.now + HOUR });
  await it.run(40); it.confirm(); await it.run(100);
  assert.equal(it.sql.exec('SELECT * FROM streams').toArray().length, 2);
  await it.run(DAY / MINUTE);  // the replays are read once more
  youtube.videos.clear();
  clock.now += 31 * DAY;
  await it.run(2);
  for (const table of ['streams', 'rounds']) assert.deepEqual(it.sql.exec(`SELECT * FROM ${table}`).toArray(), [], table);
  assert.deepEqual([...it.collector.channels].map(([id, { starts }]) => [id, starts]), [[channel(1), []]], 'the channel from the open list stays, the found one goes');
});

test('the public report holds no titles, names or ids', async () => {
  const it = world({ at: Date.parse('2026-12-24T19:58:00+08:00') });
  it.youtube.put(video(1), { channel: channel(7), title: '酒鬼女神的酒詭 首玩', start: it.clock.now, end: it.clock.now + HOUR });
  await it.run(20); it.confirm(); await it.run(20);
  const report = JSON.stringify(it.collector.report());
  assert.ok(it.stream(video(1)));
  for (const word of [video(1), channel(7), '首玩', '酒鬼', 'steam:', it.collector.secret.path, it.collector.secret.hub]) assert.ok(!report.includes(word), word);
});

test('when something stops, the report says so', async () => {
  const it = world(), { youtube, clock } = it, problems = () => it.collector.report().problems;
  assert.deepEqual(problems(), ['正要開始收，等 1 分鐘']);
  await it.run(12 * 60 - 1);
  assert.deepEqual(problems(), []);
  await it.run(2);
  assert.deepEqual(problems(), ['有 12 小時沒收到開台通知'], 'also when none has ever come');
  it.confirm();
  await it.tell(youtube.put(video(1), { channel: channel(1), title: '開台', start: clock.now, end: clock.now + HOUR }));
  await it.run(1);
  assert.deepEqual(problems(), []);
  youtube.broken = { status: 503, code: 503, errors: [{ reason: 'backendError' }] };
  await it.run(70);
  assert.match(problems()[0], /^YouTube 有 \d+ 分鐘沒給資料：YouTube 503 backendError$/);
  youtube.broken = null;
  await it.run(12);
  assert.deepEqual(problems(), []);
  it.collector.site = async () => { throw new Error('site 503'); };
  for (const name of ['begun', 'namesAt']) it.collector.status[name] -= 3 * DAY;
  assert.deepEqual(problems(), ['超過 3 天讀不到雷達的遊戲名單']);
  clock.now += 90 * MINUTE;
  assert.deepEqual(problems(), ['收集程式停了 91 分鐘']);
});

test('small rules', () => {
  const now = START;
  assert.equal(nextCheck(now, now + 30 * MINUTE), now + 31 * MINUTE);
  assert.equal(nextCheck(now, now + 9 * DAY), now + 12 * HOUR);
  assert.equal(nextCheck(now, now - 5 * MINUTE), now + MINUTE);
  assert.equal(nextCheck(now, now - 3 * HOUR), now + 30 * MINUTE);
  const habit = { swept: now - 3 * HOUR, starts: [now - 2 * DAY - HOUR] };
  assert.ok(likely(habit, now) > likely({ ...habit, starts: [now - 2 * DAY - 8 * HOUR] }, now), 'the hour it usually starts at');
  assert.ok(likely({}, now) > likely(habit, now), 'never read yet');
  assert.deepEqual([{ title: '新遊戲' }, { title: '新しいゲーム' }, { title: 'GTA VI' }, { title: 'GTA VI', language: 'zh-TW' }, { title: '新遊戲', language: 'ja' }].map(chinese), [true, false, false, true, false]);
  assert.deepEqual(channelsOfList(`a,b,,${channel(1)},,,,,Active,,TW\r\nc,d,,${channel(2)},,,,,Graduated,,TW\r\ne,f,,,,,,,Active,,TW\r\ng,h,,${channel(1)},,,,,Preparing,,TW`), [channel(1)]);
});
