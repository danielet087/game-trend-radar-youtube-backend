// Stands in for the radar's own Worker: its lists hold one game.
const GAME = { appid: 4150720, display_name: '酒鬼女神的酒詭', name_en: 'Pukey Goddess', release_start: '2026-12-22', followers: 900 };

export default {
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/game-trend-radar/data/catalog.json') return Response.json({ games: [GAME] });
    if (pathname === '/game-trend-radar/data/twitch_series/index.json') return Response.json({ games: {} });
    return pathname.startsWith('/game-trend-radar/data/') ? Response.json({ games: [] }) : new Response(null, { status: 404 });
  },
};
