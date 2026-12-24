// Follows live streams on YouTube. One look a minute, driven by the Worker's alarm.
//
// YouTube shows a stream's game on its site but not in its official interface, so streams are searched for and channels are remembered:
//   wide    four times a day, whatever is live in Chinese in the gaming category, most watched first; the title tells the game
//   search  then single games of the radar by name; both also find channels nobody has listed
//   push    YouTube tells us the moment a channel we know schedules a stream or goes live (costs no quota)
//   timer   a stream we already know is scheduled is asked about from its starting time on
//   count   in case a notice was lost: how many videos each channel has, 50 channels to a unit; one with a new video is read
//   sweep   the rest of the day's units reads the newest uploads of the channels likeliest to have started
import { LISTS, gamesOf, matcher } from './names.mjs';
import { BAD_KEY, BATCH, channelOfTopic, lookUp, newest, quotaDay, randomHex, search, signed, subscribe, videoCounts, videosOfNotice } from './youtube.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, TAIPEI = 8 * HOUR;
const UNITS = 10_000, SEARCHES = 100;  // YouTube's free allowance a day
const KEEP = 30 * DAY;                 // YouTube's limit on keeping its data
const LEASE = 5 * DAY;
const ROUND = 10 * MINUTE;             // how often the viewers of a live stream are read
const SEARCH_AT = [15, 20, 21.5, 23];  // hours in Taiwan; each round has its share of the day's searches
const PAGES = 12;                      // how many of a round's searches may go to whatever is live, 50 streams each; the rest names a game
const GAMES = 24;                      // how many are lined up for that rest
const WIDE = '遊戲|直播|實況|聊天|歡迎';  // a live search without a word finds nothing; most Chinese streams have one of these in title or description
const SHARDS = 8;                      // the channels are saved in this many rows: a row may hold 2 MB
const LIST = 'https://raw.githubusercontent.com/TaiwanVtuberData/TaiwanVTuberTrackingData/HEAD/DATA/TW_VTUBER_TRACK_LIST.csv';
const CHINESE = { regionCode: 'TW', relevanceLanguage: 'zh-Hant' };
const DELAYS = [1, 2, 5, 10, 30, 60, 120, 240];  // minutes; the last bucket holds the rest

/** Two ways to put a game's name to the search. The trial counts which one finds more. */
const ASK = {
  one: ({ title }) => title,
  any: ({ title, names }) => [...new Set([title, ...names])].slice(0, 4).map((name) => `"${name.replace(/["|]/g, ' ')}"`).join('|'),
};

/** When to ask again about a stream that has not started: from its time on, often at first. Notices report changes before that. */
export function nextCheck(now, scheduled) {
  const late = now - scheduled;
  if (late < 0) return Math.min(scheduled + MINUTE, now + 12 * HOUR);
  return now + (late < 15 * MINUTE ? MINUTE : late < HOUR ? 5 * MINUTE : late < DAY ? 30 * MINUTE : 12 * HOUR);
}

/** Half of all streams start between 19:00 and 22:00 in Taiwan. */
const evening = (at) => (new Date(at + TAIPEI).getUTCHours() >= 18 ? 3 : 1);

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

const shard = (id) => id.charCodeAt(id.length - 2) % SHARDS;

export class Collector {
  /** `site` reads one of the radar's own public files, by its path under data/. */
  constructor({ sql, fetch, site, now = Date.now, key = '', url = '' }) {
    Object.assign(this, { sql, fetch, site, now, key, url });
    sql.exec('CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS inbox (n INTEGER PRIMARY KEY, kind TEXT, id TEXT, channel TEXT, at INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS streams (id TEXT PRIMARY KEY, seen INTEGER, value TEXT) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS rounds (at INTEGER PRIMARY KEY, viewers TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
    // Read and written as a few whole rows: the free plan counts rows, not bytes.
    this.channels = new Map(Array.from({ length: SHARDS }, (_, n) => this.load(`channels${n}`, [])).flat());
    this.changed = new Set();  // shards with a channel that changed since they were saved
    this.open = new Map(this.load('open', []));
    this.status = { begun: 0, tickAt: 0, pausedUntil: 0, listDue: 0, namesDue: 0, namesAt: 0, planAt: 0, census: 0, left: 0, pages: 0, page: null, queue: [], lastOk: 0, lastPush: 0, error: null, fault: null,
      ...this.load('status', {}) };
    this.day = this.load('day', null);
    this.secret = this.load('secret', null);
    if (!this.secret) this.save('secret', this.secret = { path: randomHex(16), hub: randomHex(20) });
  }

  load(name, otherwise) {
    const [row] = this.sql.exec('SELECT value FROM state WHERE name = ?', name).toArray();
    return row ? JSON.parse(row.value) : otherwise;
  }
  save(name, value) { this.sql.exec('INSERT OR REPLACE INTO state VALUES (?, ?)', name, JSON.stringify(value)); }

  count(name, by = 1) { this.day[name] = (this.day[name] || 0) + by; }
  mark(id, facts) { this.channels.set(id, { ...this.channels.get(id), ...facts }); this.changed.add(shard(id)); }

  /** The key of the game a title names, or null. */
  label(title) { return (this.matcher ||= matcher(this.load('games', [])))(title); }

  /** The game the streamer's own tags name, if it is only one: tags are often left over from other streams. */
  tagged(tags) {
    const keys = new Set(tags.map((tag) => this.label(tag)).filter(Boolean));
    return keys.size === 1 ? [...keys][0] : null;
  }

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
    if (!this.key) { this.status.tickAt = now; this.save('status', this.status); return; }
    const steps = ['empty', 'readList', 'readNames', 'renew'];
    if (this.day?.day !== day) {
      if (this.day) this.sql.exec('INSERT OR REPLACE INTO days VALUES (?, ?)', this.day.day, JSON.stringify(this.day));
      this.day = { day, units: 0, searches: 0 };
      steps.unshift('forget');
    }
    this.minutesLeft = minutesLeft;
    this.status.begun ||= now;
    if (now >= this.status.pausedUntil) steps.push('plan', 'searchRound', 'census', 'sweep', 'look');
    steps.push('store');
    for (const step of steps) {
      // One broken step must not stop the others.
      try { await this[step](now); } catch (error) {
        this.count('faults');
        this.status.fault = { step, at: now, message: String(error?.message || error).slice(0, 200) };
      }
    }
    this.status.tickAt = now;
    this.save('status', this.status);
  }

  /** All at once at the end: stopped in the middle of a minute, it finds what came in still in the inbox. */
  store() {
    this.count('ticks');
    if (this.emptied) this.sql.exec('DELETE FROM inbox WHERE n <= ?', this.emptied);
    this.save('day', this.day);
    for (const n of this.changed) this.save(`channels${n}`, [...this.channels].filter(([id]) => shard(id) === n));
    this.changed.clear();
    this.save('open', [...this.open]);
  }

  empty(now) {
    const rows = this.sql.exec('SELECT * FROM inbox ORDER BY n').toArray();
    for (const { kind, id, channel, at } of rows) {
      if (kind === 'lease') {
        // Renewals are spread out, and early enough to try more than once.
        this.mark(channel, { asked: 0, since: this.channels.get(channel)?.since || at, renew: at + Number(id) * (0.6 + Math.random() * 0.2) });
        this.count('leases');
      } else {
        const entry = this.follow(id, 'push', now);
        if (entry) entry.pushed = [...entry.pushed || [], at].slice(-6);
        this.status.lastPush = at;
        this.count('pushes');
      }
    }
    this.emptied = rows.at(-1)?.n;
  }

  /** Ask about a video now. `how` is kept as the way its start was noticed. */
  follow(id, how, now) {
    const entry = this.open.get(id);
    // A stream we already saw end is left alone: changing its title afterwards brings a notice too.
    if (!entry && !this.over(id)) this.open.set(id, { due: now, how, looks: 0, found: now });
    else if (entry && entry.state !== 'live' && entry.state !== 'ended') Object.assign(entry, { due: now, how });
    return this.open.get(id);
  }

  over(id) { return this.sql.exec("SELECT json_extract(value, '$.state') AS state FROM streams WHERE id = ?", id).toArray()[0]?.state === 'ended'; }

  /** Once a day, the open list of VTubers. After a failure: again in an hour, with the channels known so far. */
  async readList(now) {
    if (now < this.status.listDue) return;
    this.status.listDue = now + HOUR;
    const response = await this.fetch(LIST, { signal: AbortSignal.timeout(20_000) });
    const ids = response.ok ? channelsOfList(await response.text()) : [];
    for (const id of ids) if (!this.channels.has(id)) this.mark(id, { from: 'list' });
    if (ids.length) this.status.listDue = now + DAY;
  }

  /** Once a day, the radar's games and all their names. */
  async readNames(now) {
    if (now < this.status.namesDue) return;
    this.status.namesDue = now + HOUR;
    const lists = [];
    for (const path of LISTS) lists.push(await (await this.site(path)).json());
    this.save('games', gamesOf(lists));
    this.matcher = null;
    this.status.namesAt = now;
    this.status.namesDue = now + DAY;
  }

  async renew(now) {
    const due = [...this.channels].filter(([, c]) => !(c.renew > now) && !(c.asked > now - 30 * MINUTE)).slice(0, 12);
    // A few at a time only in groups, so that not every row is written every minute.
    if (due.length < 12 && Math.floor(now / MINUTE) % 5) return;
    const options = { callback: `${this.url}/push/${this.secret.path}`, secret: this.secret.hub, lease: LEASE / 1000 };
    await together(due, async ([id]) => {
      this.mark(id, { asked: now });
      await subscribe(this.fetch, id, options).catch(() => this.count('hubErrors'));
    });
  }

  /** Runs one API call and keeps the account of the day's allowance. Null when it failed, or when an earlier one was refused for good. */
  async spend(kind, run) {
    if (this.now() < this.status.pausedUntil) return null;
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
      if (error.key) this.status.pausedUntil = this.now() + 2 * MINUTE;  // short, for whoever is just putting the right one in
      return null;
    }
  }

  /** Starts a round of searches. Which games by name: new ones not seen on YouTube yet, and in turn with them those streamed most lately. */
  plan(now) {
    const midnight = Math.floor((now + TAIPEI) / DAY) * DAY - TAIPEI;
    const { planAt, namesAt } = this.status, first = !planAt && namesAt && now;  // the very first time: at once, so that there is something to see
    const round = SEARCH_AT.map((hour) => midnight + hour * HOUR).findLast((at) => at <= now && now < at + HOUR) || first;
    if (!round || planAt >= round) return;
    this.status.planAt = now;
    const played = new Map();
    const streams = "SELECT json_extract(value, '$.title') AS title, json_extract(value, '$.started') AS started FROM streams WHERE seen > ?";
    for (const { title, started } of this.sql.exec(streams, now - 21 * DAY).toArray()) {
      const key = started && this.label(title);
      if (key) played.set(key, Math.max(played.get(key) || 0, started));
    }
    const age = (game) => (now - Date.parse(game.release)) / DAY;
    const fresh = this.load('games', []).filter((game) => game.release && !played.has(game.key) && age(game) > -1.5 && age(game) < 60)
      .sort((a, b) => (age(b) < 7) - (age(a) < 7) || b.fame - a.fame).map(({ key }) => key);
    const lately = [...played].sort(([, a], [, b]) => b - a).map(([key]) => key);
    const queue = Array.from({ length: GAMES }, (_, n) => [fresh[n], lately[n]]).flat().filter(Boolean).slice(0, GAMES);
    Object.assign(this.status, { left: Math.floor(SEARCHES / SEARCH_AT.length), pages: PAGES, page: null, queue });
  }

  /** One search, and the account of what it brought: with `key` for the streams of one game, without for all the radar's games. */
  async find(how, params, now, key) {
    if (this.status.left < 1 || this.day.searches >= SEARCHES) return null;
    this.status.left -= 1;
    const answer = await this.spend('search', () => search(this.fetch, this.key, { ...CHINESE, ...params }));
    if (!answer) { this.status.left += 1; return null; }
    const tally = (this.day.search ||= {})[how] ||= { asked: 0, found: 0, named: 0, newChannels: 0 };
    tally.asked += 1;
    for (const { id, title, channel } of answer.found) {
      const game = this.label(title), named = chinese({ title }) && (key ? game === key : game !== null);
      tally.found += 1;
      tally.named += named;
      tally.newChannels += named && !this.channels.has(channel);
      this.follow(id, key ? 'search' : 'wide', now);
    }
    return answer;
  }

  /** At most five searches a minute: whatever is live, page after page, and then single games. */
  async searchRound(now) {
    if (!this.status.pages) {
      const games = new Map(this.load('games', []).map((game) => [game.key, game]));
      await together(this.status.queue.splice(0, 5), async (key) => {
        const how = this.day.searches % 2 ? 'any' : 'one';
        if (games.has(key)) await this.find(how, { q: ASK[how](games.get(key)) }, now, key);
      });
      return;
    }
    for (let n = 0; n < 5 && this.status.pages; n++) {
      const { pages, page } = this.status;
      const answer = await this.find('wide', { q: WIDE, videoCategoryId: '20', order: 'viewCount', ...page && { pageToken: page } }, now);
      if (!answer && now < this.status.pausedUntil) return;  // asked again as soon as YouTube takes the key
      Object.assign(this.status, { page: answer?.next, pages: answer?.next ? pages - 1 : 0 });
    }
  }

  /** 50 channels to a unit: how many videos each has now. One that has more than last time is the first to be read below. */
  async census(now) {
    const ids = [...this.channels.keys()];
    for (let calls = evening(now); calls && ids.length; calls--) {
      const batch = ids.slice(this.status.census, this.status.census + BATCH);
      this.status.census = batch.length < BATCH ? 0 : this.status.census + BATCH;
      if (!batch.length) continue;
      for (const [id, videos] of await this.spend('census', () => videoCounts(this.fetch, this.key, batch)) || []) {
        const before = this.channels.get(id)?.videos;
        if (videos !== before) this.mark(id, { videos, ...videos > before && { grew: true } });
      }
    }
  }

  /** The safety net: whatever is left of the day's units reads the newest uploads of the channels likeliest to have started. */
  async sweep(now) {
    let left = 0;  // the rest of the day in minutes, an evening one counted three times
    for (let ahead = 0; ahead < this.minutesLeft; ahead += 10) left += 10 * evening(now + ahead * MINUTE);
    const many = Math.min(12, Math.floor((UNITS * 0.9 - this.day.units) * evening(now) / left));
    const due = [...this.channels].filter(([, { swept = 0, grew }]) => grew || swept < now - ROUND).map((row) => [row[1].grew ? Infinity : likely(row[1], now), row])
      .sort((a, b) => b[0] - a[0]).slice(0, Math.max(0, many));
    await together(due, async ([, [id, { swept = 0, grew }]]) => {
      const videos = await this.spend('sweep', () => newest(this.fetch, this.key, id));
      if (videos) this.mark(id, { swept: now, grew: undefined });
      for (const video of videos || []) {
        if (video.at > Math.max(swept - HOUR, now - KEEP) && !this.open.has(video.id)) this.follow(video.id, grew ? 'count' : 'sweep', now);
      }
    });
  }

  async look(now) {
    if (this.day.units > UNITS * 0.98) return;
    const due = [], early = [];
    for (const row of this.open) (row[1].due <= now ? due : early).push(row);
    if (!due.length) return;
    // New ones first, then what waited longest. At most 12 calls a minute; the rest is still due at the next one.
    due.sort(([, a], [, b]) => (a.state === 'live') - (b.state === 'live') || a.due - b.due);
    // A call costs the same for 1 video as for 50, so the empty places go to the streams that are up next.
    const spare = BATCH * Math.ceil(due.length / BATCH) - due.length;
    early.sort(([, a], [, b]) => a.due - b.due);
    const ids = [...due, ...early.filter(([, entry]) => entry.state === 'upcoming').slice(0, spare)].map(([id]) => id), batches = [];
    while (ids.length && batches.length < 12) batches.push(ids.splice(0, BATCH));
    const viewers = {};
    await together(batches, async (batch) => {
      const found = await this.spend('look', () => lookUp(this.fetch, this.key, batch));
      if (found) for (const id of batch) this.settle(id, found.get(id), now, viewers);
    });
    if (Object.keys(viewers).length) this.sql.exec('INSERT OR REPLACE INTO rounds VALUES (?, ?)', now, JSON.stringify(viewers));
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
    // A new channel is remembered if it streams games in Chinese; from then on YouTube tells us of its starts.
    const known = this.channels.has(video.channel);
    if (!known && chinese(video) && (video.category === '20' || this.label(video.title))) this.mark(video.channel, { from: entry.how });
    else if (!known) { this.open.delete(id); return; }
    const before = entry.state;
    entry.state = video.state;
    if (video.state === 'upcoming') {
      const expected = video.scheduled ?? entry.found;
      if (now - expected > KEEP) { this.close(id, entry, video); return; }  // a room nobody will ever open
      // A notice can be a moment ahead of the API, so after one it is asked about once more.
      if (now - (entry.pushed?.at(-1) ?? 0) < 2 * MINUTE) entry.due = now + 2 * MINUTE;
      else Object.assign(entry, { due: nextCheck(now, expected), how: 'timer' });
    }
    if (video.state === 'live') {
      // Everything live is asked about at the same minutes, 50 to a call; less often when the day's units run short.
      const wait = ROUND * (this.day.units > UNITS * 0.8 ? 3 : 1);
      Object.assign(entry, { due: Math.floor(now / wait + 1) * wait, viewers: video.viewers });
      if (video.viewers !== null) viewers[id] = video.viewers;
      if (before !== 'live') this.started(entry, video, now);
    }
    if (video.state === 'ended') {
      if (before === 'ended') { this.close(id, entry, video); return; }
      entry.due = Math.max(now, video.ended + DAY);  // the replay's views are read once more a day after the end
      if (video.started) this.habit(video);
      this.review(entry, video);
    }
    const mark = [video.state, video.title, video.scheduled].join('\n');
    if (mark !== entry.mark) this.keep(id, { ...video, tagged: this.tagged(video.tags), ...facts(entry) }, now);
    entry.mark = mark;
    if (video.state === 'ended' && entry.due <= now) this.open.delete(id);
  }

  /** The hours a channel starts at, for the sweep. */
  habit({ channel, started }) {
    const { starts = [] } = this.channels.get(channel);
    if (!starts.includes(started)) this.mark(channel, { starts: [...starts, started].sort().slice(-10) });
  }

  started(entry, video, now) {
    entry.seenLive = now;
    this.count('live');
    this.count(this.label(video.title) ? 'byTitle' : this.tagged(video.tags) ? 'byTags' : 'noGame');
    this.habit(video);
    if (!(video.started > this.channels.get(video.channel).since)) return;  // it began before we were listening, so its delay says nothing
    const minutes = (now - video.started) / MINUTE, bucket = DELAYS.findIndex((limit) => minutes <= limit);
    const tally = (this.day.delays ||= {})[entry.how] ||= Array(DELAYS.length + 1).fill(0);
    tally[bucket < 0 ? DELAYS.length : bucket] += 1;
  }

  /** After a stream: was it seen live at all, and did YouTube tell us of its start? Only for channels we were listening to. */
  review({ seenLive, pushed = [] }, { channel, started, ended }) {
    if (!(started > this.channels.get(channel).since)) return;
    this.count('over');
    if (!seenLive) this.count('missed');
    if (pushed.some((at) => at > started - MINUTE && at < Math.min(started + 10 * MINUTE, ended))) this.count('told');
  }

  keep(id, value, now) { this.sql.exec('INSERT OR REPLACE INTO streams VALUES (?, ?, ?)', id, now, JSON.stringify(value)); }

  close(id, entry, last) {
    const [row] = this.sql.exec('SELECT value FROM streams WHERE id = ?', id).toArray();
    if (row) this.keep(id, { ...JSON.parse(row.value), ...last, ...facts(entry) }, this.now());
    this.open.delete(id);
  }

  /** Nothing of YouTube's is kept longer than 30 days, and a found channel that stopped streaming is let go. */
  forget(now) {
    this.sql.exec('DELETE FROM streams WHERE seen < ?', now - KEEP);
    this.sql.exec('DELETE FROM rounds WHERE at < ?', now - KEEP);
    for (const [id, { from, starts = [], swept }] of this.channels) {
      const recent = starts.filter((at) => at > now - KEEP);
      if (recent.length === starts.length && (recent.length || from === 'list')) continue;
      if (recent.length || from === 'list' || !swept) this.mark(id, { starts: recent });
      else { this.channels.delete(id); this.changed.add(shard(id)); }
    }
  }

  // ---- what can be read

  /** What is live now, game by game, one line a stream: the numbers as YouTube gives them, no sums and no ranking. */
  live() {
    if (this.shown?.at > this.now() - MINUTE / 2) return this.shown;
    const ids = [...this.open].filter(([, entry]) => entry.state === 'live').map(([id]) => id), games = new Map(), others = [];
    const known = new Map(this.load('games', []).map((game) => [game.key, game]));
    for (const { id, value } of this.sql.exec('SELECT id, value FROM streams WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids)).toArray()) {
      const { title, channelTitle, started, tagged } = JSON.parse(value), named = this.label(title), key = named || (known.has(tagged) ? tagged : null);
      const list = key ? (games.get(key) || games.set(key, { title: known.get(key).title, release: known.get(key).release, streams: [] }).get(key)).streams : others;
      list.push({ id, title, channel: channelTitle, started, viewers: this.open.get(id).viewers, byTags: !named && key !== null });
    }
    const latest = (a, b) => b.started - a.started;
    others.sort(latest);
    for (const { streams } of games.values()) streams.sort(latest);
    return this.shown = { at: this.now(), tickAt: this.status.tickAt, others,
      games: [...games.values()].sort((a, b) => (b.release || '').localeCompare(a.release || '') || a.title.localeCompare(b.title)) };
  }

  /** Our own workings only, no YouTube data, so that it can be public. */
  report() {
    const now = this.now(), leased = [...this.channels.values()].filter((c) => c.renew > now).length;
    const past = this.sql.exec('SELECT value FROM days ORDER BY day DESC LIMIT 14').toArray().map((row) => JSON.parse(row.value));
    const from = {};
    for (const c of this.channels.values()) from[c.from] = (from[c.from] || 0) + 1;
    const { queue, left, pages, page, census, ...status } = this.status;
    return { now, problems: this.problems(), ...status, channels: this.channels.size, from, leased, following: this.open.size,
      delayMinutes: DELAYS, today: this.day, past };
  }

  /** What the owner should be told, in his language. Empty when all is well. */
  problems() {
    const now = this.now(), { begun, tickAt, namesAt, lastOk, lastPush, pausedUntil, error } = this.status;
    const minutes = (at) => Math.round((now - at) / MINUTE), quiet = Math.floor((now - Math.max(lastPush, begun)) / HOUR);
    if (!this.key) return ['還沒有放 YouTube 鑰匙（YOUTUBE_API_KEY）'];
    if (!begun) return ['正要開始收，等 1 分鐘'];
    if (now - tickAt > HOUR) return [`收集程式停了 ${minutes(tickAt)} 分鐘`];
    const found = [];
    if (BAD_KEY.test(error)) found.push(`YouTube 不收這把鑰匙：${error}`);
    // YouTube may take the allowance away from a project that nobody used for 90 days.
    else if (pausedUntil > now && this.day.units < 500) found.push('YouTube 沒有給這個 Google 專案額度，可能是太久沒用被收回了');
    else if (now - Math.max(lastOk, begun) > HOUR) {
      found.push(pausedUntil > now ? `YouTube 今天的額度用完了，台灣時間 ${new Date(pausedUntil + TAIPEI).toISOString().slice(11, 16)} 恢復`
        : `YouTube 有 ${minutes(Math.max(lastOk, begun))} 分鐘沒給資料：${error}`);
    }
    if (quiet >= 12) found.push(`有 ${quiet} 小時沒收到開台通知`);
    if (now - Math.max(namesAt, begun) > 3 * DAY) found.push('超過 3 天讀不到雷達的遊戲名單');
    return found;
  }
}

const facts = ({ how, seenLive, pushed }) => ({ how, seenLive, pushed });

/** At most five at a time: Cloudflare holds back the seventh open request. */
async function together(items, run) {
  const queue = [...items];
  await Promise.all(Array.from({ length: 5 }, async () => { while (queue.length) await run(queue.shift()); }));
}
