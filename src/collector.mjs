// Follows live streams on YouTube. One look a minute, driven by the Worker's alarm.
//
// How a stream is noticed, best first:
//   push    YouTube tells us the moment a channel schedules a stream or goes live (no quota)
//   timer   a stream we already know is scheduled is asked about from its starting time on
//   search  a search every 15 minutes for the most watched Chinese game streams, which also finds new channels
//   sweep   the rest of the day's units reads the newest uploads of the channels likeliest to have started, in case
//           a notice was lost
import { BATCH, channelOfTopic, lookUp, newest, quotaDay, randomHex, search, signed, subscribe, videosOfNotice } from './youtube.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const UNITS = 10_000, SEARCHES = 100;  // YouTube's free allowance a day
const KEEP = 30 * DAY;                 // YouTube's limit on keeping its data
const LEASE = 5 * DAY;
const ROUND = 10 * MINUTE;             // how often the viewers of everything live are read
const LIST = 'https://raw.githubusercontent.com/TaiwanVtuberData/TaiwanVTuberTrackingData/HEAD/DATA/TW_VTUBER_TRACK_LIST.csv';
const SEARCH = [{ regionCode: 'TW', relevanceLanguage: 'zh-Hant' }, { regionCode: 'HK', relevanceLanguage: 'zh-Hant' }]
  .map((place) => ({ ...place, videoCategoryId: '20', order: 'viewCount' }));
const DELAYS = [1, 2, 5, 10, 30, 60, 120, 240];  // minutes; the last bucket holds the rest

/** When to ask again about a stream that has not started: from its time on, often at first. Notices report changes before that. */
export function nextCheck(now, scheduled) {
  const late = now - (scheduled ?? now);
  if (late < 0) return Math.min(scheduled + MINUTE, now + 12 * HOUR);
  return now + (late < 15 * MINUTE ? MINUTE : late < HOUR ? 5 * MINUTE : late < DAY ? 30 * MINUTE : 12 * HOUR);
}

/** Half of all streams start between 19:00 and 22:00 in Taiwan. */
const evening = (at) => (new Date(at + 8 * HOUR).getUTCHours() >= 18 ? 3 : 1);

/** How many starts to expect since a channel was last read: from the hours it started at before, plus a little for a new habit. */
export function likely({ swept = 0, starts = [] }, now) {
  let expected = Math.min(now - swept, 60 * DAY) / DAY * 0.05;
  for (const start of starts) {
    if (start < now - KEEP) continue;
    // The same time of day, today and on every day since the last reading, an hour either way.
    for (let at = start + Math.floor((now + HOUR - start) / DAY) * DAY; at > swept - HOUR && at > now - 7 * DAY; at -= DAY) {
      expected += Math.max(0, Math.min(now, at + HOUR) - Math.max(swept, at - HOUR)) / (2 * HOUR) / 30;
    }
  }
  return expected;
}

/** Written in Chinese: the language the streamer set, or a title with Chinese characters and no kana or hangul. */
export const chinese = ({ language, title }) => (language ? /^(zh|yue|cmn)/i.test(language)
  : /\p{Script=Han}/u.test(title) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(title));

/** YouTube channel ids of the VTubers the open list calls active or about to start. */
export function channelsOfList(csv) {
  const rows = csv.split(/\r?\n/).filter((row) => /,(Active|Preparing),/.test(row));
  return [...new Set(rows.flatMap((row) => row.match(/(?<=,)UC[\w-]{22}(?=,)/) || []))];
}

export class Collector {
  constructor({ sql, fetch, now = Date.now, key = '', url = '' }) {
    Object.assign(this, { sql, fetch, now, key, url });
    sql.exec('CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS inbox (n INTEGER PRIMARY KEY, kind TEXT, id TEXT, channel TEXT, at INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS streams (id TEXT PRIMARY KEY, seen INTEGER, value TEXT) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS rounds (at INTEGER PRIMARY KEY, viewers TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
    // Read and written whole: the free plan counts rows, not bytes.
    this.channels = new Map(this.load('channels', []));
    this.changed = false;  // whether a channel changed since it was saved
    this.open = new Map(this.load('open', []));
    this.status = this.load('status', { pausedUntil: 0, listAt: 0, searchAt: 0, roundAt: 0, lastOk: 0, lastPush: 0, error: null });
    this.day = this.load('day', null);
    this.secret = this.load('secret', null);
    if (!this.secret) this.save('secret', this.secret = { path: randomHex(16), hub: randomHex(20) });
  }

  load(name, otherwise) {
    const [row] = this.sql.exec('SELECT value FROM state WHERE name = ?', name).toArray();
    return row ? JSON.parse(row.value) : otherwise;
  }
  save(name, value) { this.sql.exec('INSERT OR REPLACE INTO state VALUES (?, ?)', name, JSON.stringify(value)); }

  count(name) { this.day[name] = (this.day[name] || 0) + 1; }
  mark(id, facts) { this.channels.set(id, { ...this.channels.get(id), ...facts }); this.changed = true; }

  // ---- what arrives from outside

  /** The hub asks whether we want a channel. The answer is its challenge, or null for no. */
  confirm(query) {
    const channel = channelOfTopic(query.get('hub.topic'));
    if (query.get('hub.mode') !== 'subscribe' || !this.channels.has(channel)) return null;
    const lease = Number(query.get('hub.lease_seconds')) * 1000 || LEASE;
    this.sql.exec('INSERT INTO inbox (kind, id, channel, at) VALUES (?, ?, ?, ?)', 'lease', String(lease), channel, this.now());
    return query.get('hub.challenge') || '';
  }

  /** A notice. It is put away at once and looked up at the next minute, together with others. */
  async notice(body, signature) {
    if (!await signed(this.secret.hub, body, signature)) return false;
    for (const { id, channel } of videosOfNotice(new TextDecoder().decode(body))) {
      this.sql.exec('INSERT INTO inbox (kind, id, channel, at) VALUES (?, ?, ?, ?)', 'push', id, channel, this.now());
    }
    return true;
  }

  // ---- once a minute

  async tick() {
    const now = this.now(), { day, minutesLeft } = quotaDay(now);
    if (this.day?.day !== day) {
      if (this.day) this.sql.exec('INSERT OR REPLACE INTO days VALUES (?, ?)', this.day.day, JSON.stringify(this.day));
      this.day = { day, units: 0, searches: 0 };
      this.forget(now);
    }
    this.minutesLeft = minutesLeft;
    this.fifth = Math.floor(now / MINUTE) % 5 === 0;  // slow work is done in groups, every five minutes
    this.empty(now);
    await this.readList(now);
    await this.renew(now);
    if (this.key && now >= this.status.pausedUntil) {
      await this.find(now);
      await this.sweep(now);
      await this.look(now);
    }
    this.count('ticks');
    if (this.changed) this.save('channels', [...this.channels]);
    this.changed = false;
    this.save('open', [...this.open]);
    this.save('status', this.status);
    this.save('day', this.day);
  }

  empty(now) {
    const rows = this.sql.exec('SELECT * FROM inbox ORDER BY n').toArray();
    for (const { kind, id, channel, at } of rows) {
      if (kind === 'lease') {
        // Renewals are spread out, and early enough to try more than once.
        this.mark(channel, { asked: 0, since: this.channels.get(channel).since || at, renew: at + Number(id) * (0.6 + Math.random() * 0.2) });
        this.count('leases');
      } else {
        this.follow(id, 'push', now);
        const entry = this.open.get(id);
        entry.pushed = [...entry.pushed || [], at].slice(-6);
        this.status.lastPush = at;
        this.count('pushes');
      }
    }
    if (rows.length) this.sql.exec('DELETE FROM inbox WHERE n <= ?', rows.at(-1).n);
  }

  /** Ask about a video now. `how` is kept as the way its start was noticed. */
  follow(id, how, now) {
    const entry = this.open.get(id);
    if (!entry) this.open.set(id, { due: now, how, looks: 0 });
    else if (entry.state !== 'live' && entry.state !== 'ended') Object.assign(entry, { due: now, how });
  }

  async readList(now) {
    if (now - this.status.listAt < DAY) return;
    this.status.listAt = now - DAY + HOUR;  // after a failure: again in an hour
    try {
      const response = await this.fetch(LIST, { signal: AbortSignal.timeout(20_000) });
      const ids = response.ok ? channelsOfList(await response.text()) : [];
      for (const id of ids) if (!this.channels.has(id)) this.mark(id, { from: 'list' });
      if (ids.length) this.status.listAt = now;
    } catch { /* yesterday's list stays in use */ }
  }

  async renew(now) {
    const due = [...this.channels].filter(([, c]) => !(c.renew > now) && !(c.asked > now - 30 * MINUTE)).slice(0, 15);
    if (due.length < 15 && !this.fifth) return;
    const options = { callback: `${this.url}/push/${this.secret.path}`, secret: this.secret.hub, lease: LEASE / 1000 };
    await together(due, async ([id]) => {
      this.mark(id, { asked: now });
      await subscribe(this.fetch, id, options).catch(() => this.count('hubErrors'));
    });
  }

  /** Runs one API call and keeps the account of the day's allowance. */
  async spend(kind, run) {
    this.count(kind === 'search' ? 'searches' : 'units');
    this.count(`calls_${kind}`);
    try {
      const result = await run();
      this.status.lastOk = this.now();
      this.status.error = null;
      return result;
    } catch (error) {
      this.count('apiErrors');
      this.status.error = error.message;
      if (error.quota && kind !== 'search') this.status.pausedUntil = this.now() + this.minutesLeft * MINUTE;
      if (error.quota && kind === 'search') this.day.searches = SEARCHES;
      if (error.key) this.status.pausedUntil = this.now() + 10 * MINUTE;
      return null;
    }
  }

  async find(now) {
    if (now - this.status.searchAt < 15 * MINUTE || this.day.searches >= SEARCHES) return;
    this.status.searchAt = now;
    const params = SEARCH[this.day.searches % SEARCH.length];
    const ids = await this.spend('search', () => search(this.fetch, this.key, params));
    for (const id of ids || []) if (!this.open.has(id)) this.follow(id, 'search', now);
  }

  /** The safety net: whatever is left of the day's units reads the newest uploads of the channels likeliest to have started. */
  async sweep(now) {
    let left = 0;  // the rest of the day in minutes, an evening one counted three times
    for (let ahead = 0; ahead < this.minutesLeft; ahead += 10) left += 10 * evening(now + ahead * MINUTE);
    const many = Math.min(12, Math.floor((UNITS * 0.9 - this.day.units) * evening(now) / left));
    const due = [...this.channels].map((row) => [likely(row[1], now), row]).sort((a, b) => b[0] - a[0]).slice(0, Math.max(0, many));
    await together(due, async ([, [id, { swept = 0 }]]) => {
      const videos = await this.spend('sweep', () => newest(this.fetch, this.key, id));
      if (videos) this.mark(id, { swept: now });
      for (const video of videos || []) {
        if (video.at > swept - HOUR && !this.open.has(video.id) && !this.known(video.id)) this.follow(video.id, 'sweep', now);
      }
    });
  }

  known(id) { return this.sql.exec('SELECT 1 FROM streams WHERE id = ?', id).toArray().length > 0; }

  async look(now) {
    const tight = this.day.units > UNITS * 0.8;
    const round = now - this.status.roundAt >= (tight ? 3 : 1) * ROUND - MINUTE / 2;
    const due = [], early = [];
    for (const [id, entry] of this.open) {
      if (entry.state === 'live' ? round : entry.due <= now) due.push(id);
      else if (entry.state === 'upcoming') early.push(id);
    }
    if (!due.length || this.day.units > UNITS * 0.98) return;
    // A call costs the same for 1 video as for 50, so the empty places go to the streams that are up next.
    const spare = BATCH * Math.ceil(due.length / BATCH) - due.length;
    early.sort((a, b) => this.open.get(a).due - this.open.get(b).due);
    const ids = [...due, ...early.slice(0, spare)], batches = [];
    while (ids.length) batches.push(ids.splice(0, BATCH));
    const viewers = {};
    await together(batches.slice(0, 14), async (batch) => {
      const found = await this.spend('look', () => lookUp(this.fetch, this.key, batch));
      if (found) for (const id of batch) this.settle(id, found.get(id), now, viewers);
    });
    if (round) {
      this.status.roundAt = now;
      this.sql.exec('INSERT OR REPLACE INTO rounds VALUES (?, ?)', now, JSON.stringify(viewers));
    }
  }

  /** What one answer about one video means for the next step. */
  settle(id, video, now, viewers) {
    const entry = this.open.get(id);
    if (!entry) return;
    entry.looks += 1;
    if (!video) {  // deleted or made private; asked once more before it is dropped
      if (entry.missing) this.close(id, entry, { gone: now }); else Object.assign(entry, { missing: true, due: now + 5 * MINUTE });
      return;
    }
    if (video.state === 'video') {
      // A stream made in YouTube Studio looks like a plain video at first, so it is asked about twice more.
      if (entry.state || entry.looks >= 3) this.open.delete(id); else entry.due = now + (entry.looks === 1 ? 5 : 30) * MINUTE;
      return;
    }
    const channel = this.channels.get(video.channel);
    if (!channel && chinese(video)) this.mark(video.channel, { from: entry.how });
    else if (!channel) { this.open.delete(id); return; }
    const before = entry.state;
    entry.state = video.state;
    if (video.state === 'upcoming') Object.assign(entry, { due: nextCheck(now, video.scheduled), how: 'timer' });
    if (video.state === 'live') {
      if (video.viewers !== null) viewers[id] = video.viewers;
      if (before !== 'live') this.started(entry, video, now);
    }
    if (video.state === 'ended') {
      // The replay's views are read once more a day later.
      if (before !== 'ended') Object.assign(entry, { due: now + DAY }); else { this.close(id, entry, video); return; }
      if (!entry.seenLive && video.started > channel?.since) this.count('missed');
    }
    const mark = [video.state, video.title, video.scheduled].join('\n');
    if (mark !== entry.mark || before !== video.state) this.keep(id, { ...video, ...facts(entry) }, now);
    entry.mark = mark;
  }

  started(entry, video, now) {
    entry.seenLive = now;
    this.count('live');
    const { since, starts = [] } = this.channels.get(video.channel);
    this.mark(video.channel, { starts: [...starts, video.started].slice(-10) });
    if (!(video.started > since)) return;  // it began before we were listening, so its delay says nothing
    const minutes = (now - video.started) / MINUTE, bucket = DELAYS.findIndex((limit) => minutes <= limit);
    const tally = (this.day.delays ||= {})[entry.how] ||= Array(DELAYS.length + 1).fill(0);
    tally[bucket < 0 ? DELAYS.length : bucket] += 1;
  }

  keep(id, value, now) { this.sql.exec('INSERT OR REPLACE INTO streams VALUES (?, ?, ?)', id, now, JSON.stringify(value)); }

  close(id, entry, last) {
    const [row] = this.sql.exec('SELECT seen, value FROM streams WHERE id = ?', id).toArray();
    if (row) this.keep(id, { ...JSON.parse(row.value), ...last, ...facts(entry) }, this.now());
    this.open.delete(id);
  }

  forget(now) {
    this.sql.exec('DELETE FROM streams WHERE seen < ?', now - KEEP);
    this.sql.exec('DELETE FROM rounds WHERE at < ?', now - KEEP);
  }

  /** Our own workings only, no YouTube data, so that it can be public. */
  report() {
    const now = this.now(), leased = [...this.channels.values()].filter((c) => c.renew > now).length;
    const past = this.sql.exec('SELECT value FROM days ORDER BY day DESC LIMIT 14').toArray().map((row) => JSON.parse(row.value));
    return { now, key: Boolean(this.key), ...this.status, channels: this.channels.size, leased, following: this.open.size,
      delayMinutes: DELAYS, today: this.day, past };
  }
}

const facts = ({ how, seenLive, pushed }) => ({ how, seenLive, pushed });

/** At most five at a time: Cloudflare holds back the seventh open request. */
async function together(items, run) {
  const queue = [...items];
  await Promise.all(Array.from({ length: 5 }, async () => { while (queue.length) await run(queue.shift()); }));
}
