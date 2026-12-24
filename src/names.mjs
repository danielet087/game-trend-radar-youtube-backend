// Which of the radar's games a title names. The names come from the radar's own public lists; nicknames.json adds what
// streamers write and no list has. Titles are kept as they are, so a better list also labels the older ones.
import nicknames from './nicknames.json' with { type: 'json' };

export const LISTS = ['catalog.json', 'twitch_series/index.json', 'steam_references.json', 'nintendo_upcoming.json'];
const FIELDS = ['display_name', 'name_zh_tw', 'name', 'name_en', 'name_zh_cn', 'name_zh_tw_traditional', 'name_zh_cn_traditional'];
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;
const cjk = (text) => text.match(CJK) || [];

export const plain = (text) => (text || '').normalize('NFKC').replace(/[™®]|[’'`´]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** One entry per game: key, title, names, release day, and how well known it is on Steam and Twitch. */
export function gamesOf([catalog, index, references, nintendo]) {
  const games = new Map();
  const add = (key, names, release, fame = 0) => {
    names = names.filter(Boolean);
    const game = games.get(key) || { key, title: names[0], names: [...nicknames.names[key] || []], release: null, fame: 0 };
    if (!cjk(game.title).length) game.title = names.find((name) => cjk(name).length) || game.title;
    game.names = [...new Set([...game.names, ...names])];
    game.release ||= /^\d{4}-\d\d-\d\d$/.test(release) ? release : null;
    game.fame = Math.max(game.fame, fame);
    games.set(key, game);
  };
  const all = (game) => FIELDS.map((field) => game[field]);
  for (const game of catalog.games) add(`steam:${game.appid}`, all(game), game.release_start, game.followers || 0);
  for (const [id, game] of Object.entries(index.games)) {
    const steam = (game.admission_sources || []).find((source) => source.startsWith('steam:'));
    add(games.has(steam) ? steam : `twitch:${id}`, [game.display_name, game.name, ...game.aliases || []], game.release_reference?.date, 20 * (game.peak_viewer_count || 0));
  }
  // The same games' Chinese names from the other two lists, joined on the English name.
  const english = new Map([...games.values()].flatMap((game) => game.names.filter((name) => !cjk(name).length).map((name) => [plain(name), game.key])));
  for (const game of references.games) add(english.get(plain(game.name_en)) || `steam:${game.appid}`, all(game), game.release_start);
  for (const game of nintendo.games) if (english.has(plain(game.name_en))) add(english.get(plain(game.name_en)), all(game), game.release_start);
  return [...games.values()];
}

/** Returns a function: title → key of the game it names, or null. The longest name wins. */
export function matcher(games) {
  const skip = new Set(nicknames.tooGeneral.map(plain)), chinese = new Map(), latin = new Map();
  for (const { key, names } of games) {
    for (const name of names.map(plain)) {
      const tight = name.replaceAll(' ', ''), signs = cjk(tight);
      if (!name || skip.has(name)) continue;
      if (!signs.length) { if (name.length >= 4 && !latin.has(name)) latin.set(name, key); continue; }
      if ((signs.length >= 3 || (signs.length === 2 && tight.length >= 4)) && !chinese.has(tight)) chinese.set(tight, key);
      // 「中文名 English」 is also known by its Chinese part, unless that drops a number: 戰慄深隧2039 is not every 戰慄深隧.
      const part = signs.join('');
      if (part.length >= 4 && tight.includes(part) && !/\p{N}/u.test(tight) && !chinese.has(part)) chinese.set(part, key);
    }
  }
  // Longest first, with the forms that are looked for worked out once.
  const longest = (names) => [...names].sort(([a], [b]) => b.length - a.length)
    .map(([name, key]) => ({ name, key, word: ` ${name} `, tight: name.length >= 9 ? name.replaceAll(' ', '') : null }));
  const inChinese = longest(chinese), inLatin = longest(latin);
  return (title) => {
    const text = plain(title), spaced = ` ${text} `, tight = text.replaceAll(' ', '');
    const a = inChinese.find(({ name }) => tight.includes(name));
    const b = inLatin.find((one) => spaced.includes(one.word) || (one.tight && tight.includes(one.tight)));
    if (!a || !b) return (a || b)?.key ?? null;
    return a.name.length * 2 >= b.name.length ? a.key : b.key;
  };
}
