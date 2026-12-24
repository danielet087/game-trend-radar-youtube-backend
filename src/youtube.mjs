// YouTube's official interfaces: the Data API and the push hub. No page is ever scraped.
const API = 'https://www.googleapis.com/youtube/v3/';
const HUB = 'https://pubsubhubbub.appspot.com/subscribe';
const TOPIC = 'https://www.youtube.com/xml/feeds/videos.xml?channel_id=';
export const BATCH = 50; // ids per videos.list call; a call costs 1 unit however many it names

/** The reasons YouTube gives when it does not take the key at all. */
export const BAD_KEY = /API_KEY|keyInvalid|SERVICE_DISABLED|accessNotConfigured/;

export class ApiError extends Error {
  constructor(status, reasons) { super(`YouTube ${status} ${reasons}`.trim()); this.status = status; this.reasons = reasons; }
  get quota() { return /quotaExceeded|dailyLimitExceeded/.test(this.reasons); }
  get key() { return BAD_KEY.test(this.reasons); }
}

async function call(fetch, key, method, params) {
  let response;
  try {
    // The key travels in a header, so an address in a log or an error never shows it.
    response = await fetch(API + method + '?' + new URLSearchParams(params), {
      headers: { 'X-Goog-Api-Key': key }, signal: AbortSignal.timeout(20_000) });
  } catch (error) { throw new ApiError(0, error.name); }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const { errors = [], details = [] } = body.error || {};
    throw new ApiError(response.status, [...errors, ...details].map((entry) => entry.reason).filter(Boolean).join(' '));
  }
  return body;
}

const time = (value) => (value ? Date.parse(value) : null);

export async function lookUp(fetch, key, ids) {
  const { items = [] } = await call(fetch, key, 'videos', { part: 'snippet,contentDetails,liveStreamingDetails,statistics', id: ids.join(','),
    fields: 'items(id,snippet(channelId,channelTitle,title,description,tags,categoryId,defaultLanguage,defaultAudioLanguage),'
      + 'contentDetails(duration),liveStreamingDetails(scheduledStartTime,actualStartTime,actualEndTime,concurrentViewers),statistics(viewCount))' });
  return new Map(items.map(({ id, snippet = {}, contentDetails, liveStreamingDetails: live, statistics = {} }) => [id, {
    channel: snippet.channelId, channelTitle: snippet.channelTitle, title: snippet.title || '',
    about: (snippet.description || '').slice(0, 500), tags: (snippet.tags || []).slice(0, 30), category: snippet.categoryId,
    language: snippet.defaultAudioLanguage || snippet.defaultLanguage || null,
    duration: contentDetails?.duration,  // a premiere is a stream too in YouTube's eyes, but one with a length from the start
    state: !live ? 'video' : live.actualEndTime ? 'ended' : live.actualStartTime ? 'live' : 'upcoming',
    scheduled: time(live?.scheduledStartTime), started: time(live?.actualStartTime), ended: time(live?.actualEndTime),
    viewers: live?.concurrentViewers === undefined ? null : Number(live.concurrentViewers),
    views: statistics.viewCount === undefined ? null : Number(statistics.viewCount),
  }]));
}

/** The newest uploads of a channel, live streams included. Costs 1 unit. A channel that is closed or empty has none. */
export async function newest(fetch, key, channel) {
  const { items = [] } = await call(fetch, key, 'playlistItems', { part: 'contentDetails', playlistId: 'UU' + channel.slice(2), maxResults: 10,
    fields: 'items(contentDetails(videoId,videoPublishedAt))' }).catch((error) => { if (error.status === 404) return {}; throw error; });
  return items.map((item) => ({ id: item.contentDetails.videoId, at: time(item.contentDetails.videoPublishedAt) }));
}

/** How many public videos each channel has, live streams included. 50 channels cost 1 unit. */
export async function videoCounts(fetch, key, channels) {
  const { items = [] } = await call(fetch, key, 'channels', { part: 'statistics', id: channels.join(','), maxResults: BATCH, fields: 'items(id,statistics(videoCount))' });
  return new Map(items.filter(({ statistics }) => statistics?.videoCount).map(({ id, statistics }) => [id, Number(statistics.videoCount)]));
}

/** One of the 100 searches a day: live streams only, 50 at most, and the token that asks for the next 50. */
export async function search(fetch, key, params) {
  const { items = [], nextPageToken: next } = await call(fetch, key, 'search', { part: 'snippet', type: 'video', eventType: 'live', maxResults: BATCH, ...params,
    fields: 'nextPageToken,items(id(videoId),snippet(channelId,title))' });
  return { next, found: items.filter((item) => item.id?.videoId).map(({ id, snippet }) => ({ id: id.videoId, channel: snippet.channelId, title: unescape(snippet.title) })) };
}

/** Titles in search results come with HTML's codes in them. */
const unescape = (text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, code) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[code]);

export async function subscribe(fetch, channel, { callback, secret, lease }) {
  const response = await fetch(HUB, { method: 'POST', signal: AbortSignal.timeout(20_000), body: new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.topic': TOPIC + channel, 'hub.callback': callback, 'hub.verify': 'async',
    'hub.secret': secret, 'hub.lease_seconds': String(lease) }) });
  await response.body?.cancel();
  if (response.status !== 202 && response.status !== 204) throw new Error(`hub ${response.status}`);
}

export const channelOfTopic = (topic) => (topic?.startsWith(TOPIC) ? topic.slice(TOPIC.length) : null);

/** Video ids in a notice. YouTube sends one for a new, edited or deleted video, and when a stream goes live. */
export const videosOfNotice = (xml) => [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>\s*<yt:channelId>(UC[\w-]{22})</g)]
  .map(([, id, channel]) => ({ id, channel }));

const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** Only the hub knows the secret, so a notice without the right signature did not come from it. */
export async function signed(secret, body, header) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['verify']);
  const given = /^sha1=([0-9a-f]{40})$/.exec(header || '')?.[1];
  return Boolean(given) && crypto.subtle.verify('HMAC', key, Uint8Array.from(given.match(/../g), (pair) => parseInt(pair, 16)), body);
}

export const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** The API's day starts at midnight in California. */
const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function quotaDay(now) {
  const part = Object.fromEntries(pacific.formatToParts(now).map(({ type, value }) => [type, value]));
  return { day: `${part.year}-${part.month}-${part.day}`, minutesLeft: 1440 - Number(part.hour) * 60 - Number(part.minute) };
}
