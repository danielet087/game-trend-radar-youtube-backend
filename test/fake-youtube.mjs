// A make-believe YouTube: the Data API, the push hub, the open list of VTubers and the radar's lists of games.
import { createHmac } from 'node:crypto';

export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const channel = (n) => `UC${String(n).padStart(22, 'c')}`;
export const video = (n) => String(n).padStart(11, 'v');

const answer = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const iso = (at) => (at ? new Date(at).toISOString() : undefined);

export class FakeYouTube {
  constructor({ now, listed = [], games = [] }) {
    Object.assign(this, { now, listed, games, videos: new Map(), asked: [], subscriptions: new Map(), broken: null, closed: new Set(), countsMove: true });
  }

  /** made = when it was put up; start = when it went live; a plain upload has neither start nor scheduled. scheduled: null = a stream without a set time. */
  put(id, facts) { this.videos.set(id, { made: this.now(), title: '', about: '歡迎來聊天', category: '20', viewers: 100, views: 5, ...facts }); return id; }

  fetch = async (address, { body, headers } = {}) => {
    const url = new URL(address), query = url.searchParams, method = url.pathname.split('/').pop(), now = this.now();
    this.asked.push({ host: url.hostname, method, at: now, query, key: new Headers(headers).get('X-Goog-Api-Key') });
    if (url.hostname === 'raw.githubusercontent.com') return answer(['id,name,,YouTube,,,,,status', ...this.listed.map((id) => `x,n,,${id},,,,,Active,,TW`)].join('\n'));
    if (url.hostname === 'pubsubhubbub.appspot.com') {
      const form = new URLSearchParams(await new Response(body).text());
      this.subscriptions.set(form.get('hub.topic').split('=')[1], Object.fromEntries(form));
      return new Response(null, { status: 202 });
    }
    if (this.broken) { const { status, ...rest } = this.broken; return answer({ error: rest }, status); }
    if (method === 'playlistItems' && this.closed.has(`UC${query.get('playlistId').slice(2)}`)) return answer({ error: { errors: [{ reason: 'playlistNotFound' }] } }, 404);
    if (method === 'playlistItems') {
      const items = [...this.videos].filter(([, v]) => v.channel.slice(2) === query.get('playlistId').slice(2) && v.made <= now)
        .sort(([, a], [, b]) => b.made - a.made).slice(0, 10);
      return answer({ items: items.map(([id, v]) => ({ contentDetails: { videoId: id, videoPublishedAt: iso(v.made) } })) });
    }
    if (method === 'channels') {
      const made = (id) => (this.countsMove ? [...this.videos.values()].filter((v) => v.channel === id && v.made <= now).length : 7);
      return answer({ items: query.get('id').split(',').filter((id) => !this.closed.has(id)).map((id) => ({ id, statistics: { videoCount: String(made(id)) } })) });
    }
    if (method === 'search') {
      // Without a word a search for live streams finds nothing.
      const words = (query.get('q') || '').split('|').map((word) => word.replaceAll('"', '')).filter(Boolean), from = Number(query.get('pageToken') || 0);
      const items = [...this.videos].filter(([, v]) => v.start <= now && !(v.end <= now) && words.some((word) => `${v.title} ${v.about}`.includes(word))
        && (!query.has('videoCategoryId') || v.category === query.get('videoCategoryId')));
      return answer({ nextPageToken: items.length > from + 50 ? String(from + 50) : undefined,
        items: items.slice(from, from + 50).map(([id, v]) => ({ id: { videoId: id }, snippet: { channelId: v.channel, title: v.title.replaceAll('&', '&amp;') } })) });
    }
    return answer({ items: query.get('id').split(',').filter((id) => this.videos.get(id)?.made <= now).map((id) => this.resource(id, now)) });
  };

  resource(id, now) {
    const { channel: channelId, title, about, tags, category, language, scheduled, start, end, viewers, views } = this.videos.get(id), live = start <= now && !(end <= now);
    return { id, snippet: { channelId, channelTitle: `name of ${channelId}`, title, description: about, tags, categoryId: category, defaultAudioLanguage: language },
      ...(start || scheduled) && { liveStreamingDetails: { scheduledStartTime: scheduled === null ? undefined : iso(scheduled || start), actualStartTime: start <= now ? iso(start) : undefined,
        actualEndTime: end <= now ? iso(end) : undefined, concurrentViewers: live && viewers !== null ? String(viewers) : undefined } },
      statistics: { viewCount: String(views) } };
  }

  /** The radar's public lists; only the first one holds games here. */
  site = async (path) => answer(path === 'catalog.json' ? { games: this.games } : { games: path.startsWith('twitch') ? {} : [] });

  /** What the hub would send about a video, signed with the secret it was given. */
  notice(id) {
    const { channel: from } = this.videos.get(id), body = Buffer.from(`<feed><entry><yt:videoId>${id}</yt:videoId>\n  <yt:channelId>${from}</yt:channelId></entry></feed>`);
    return { body, signature: `sha1=${createHmac('sha1', this.subscriptions.get(from)['hub.secret']).update(body).digest('hex')}` };
  }

  confirmation(id) {
    return new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.topic': this.subscriptions.get(id)['hub.topic'], 'hub.challenge': `yes-${id}`, 'hub.lease_seconds': '432000' });
  }
}
