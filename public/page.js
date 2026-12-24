// Draws /live and /status, again every minute while the page is in view.
const $ = (id) => document.getElementById(id);
const make = (tag, text, ...children) => { const node = document.createElement(tag); if (text) node.textContent = text; node.append(...children); return node; };
const number = new Intl.NumberFormat('zh-TW'), clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Taipei' });

function since(started, now) {
  const minutes = Math.max(0, Math.round((now - started) / 60_000)), hours = Math.floor(minutes / 60);
  return minutes < 1 ? '剛開' : `開了 ${hours ? `${hours} 小時 ` : ''}${minutes % 60 || !hours ? `${minutes % 60} 分` : ''}`.trim();
}

function row({ id, title, channel, viewers, started, byTags }, now) {
  const link = make('a', '', make('b', title), make('span', `${channel}・${since(started, now)}${byTags ? '・標題沒寫遊戲，看標籤認的' : ''}`),
    viewers === null || viewers === undefined ? make('strong', '', make('small', '沒公開人數')) : make('strong', number.format(viewers), make('small', '人在看')));
  link.href = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  return make('li', '', link);
}

function draw({ games, others }, now, working) {
  $('games').replaceChildren(...games.map(({ title, release, streams }) => make('section', '',
    make('h2', title, make('small', release ? `${release.replaceAll('-', '/')} 發售` : '')), make('ul', '', ...streams.map((stream) => row(stream, now))))));
  if (!games.length && working) $('games').append(make('p', '現在沒有人在開雷達上的遊戲。'));
  $('others').hidden = !others.length;
  $('others').querySelector('ul').replaceChildren(...others.map((stream) => row(stream, now)));
}

function workings({ problems, begun, tickAt, today, channels, leased, from, now, delayMinutes }) {
  const bad = problems.length > 0;
  $('state').className = bad ? 'bad' : '';
  $('state').textContent = bad ? problems.join('；')
    : `${clock.format(tickAt)} 更新${now - begun < 6 * 3_600_000 ? '。剛開始收，頻道還在一批一批加進來，幾個小時後才會齊。' : ''}`;
  const tallies = Object.values(today?.delays || {}), within = (limit) => tallies.flatMap((tally) => tally.filter((_, i) => (delayMinutes[i] ?? Infinity) <= limit)).reduce((a, b) => a + b, 0);
  const lines = {
    今天的額度: `${number.format(today?.units || 0)} / 10,000 點，搜尋 ${today?.searches || 0} / 100 次`,
    等通知的頻道: `${number.format(leased)} / ${number.format(channels)}，其中 ${number.format(channels - (from.list || 0))} 個是找到的`,
    今天看到開台: `${number.format(today?.live || 0)} 場`,
    認得出遊戲: `標題有寫 ${today?.byTitle || 0} 場，看標籤 ${today?.byTags || 0} 場`,
    開台後多久看到: `2 分鐘內 ${within(2)} 場，10 分鐘內 ${within(10)} 場，更久 ${within(Infinity) - within(10)} 場`,
    播完才發現: `${today?.missed || 0} 場（今天播完的有 ${today?.over || 0} 場）`,
    開台時有收到通知: `${today?.told || 0} 場`,
  };
  $('workings').querySelector('dl').replaceChildren(...Object.entries(lines).flatMap(([name, value]) => [make('dt', name), make('dd', value)]));
}

async function load() {
  if (document.hidden) return;
  try {
    const [live, status] = await Promise.all(['live', 'status'].map(async (path) => { const response = await fetch(path); if (!response.ok) throw new Error(response.status); return response.json(); }));
    draw(live, status.now, !status.problems.length);
    workings(status);
  } catch {
    $('state').className = 'bad';
    $('state').textContent = '現在讀不到，等一下會自己再試。';
  }
}

load();
setInterval(load, 60_000);
document.addEventListener('visibilitychange', load);
