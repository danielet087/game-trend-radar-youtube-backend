// Draws /live and /status, again every minute while the page is in view.
const $ = (id) => document.getElementById(id);
const make = (tag, text, ...children) => { const node = document.createElement(tag); if (text) node.textContent = text; node.append(...children); return node; };
const number = new Intl.NumberFormat('zh-TW'), clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Taipei' });

function since(started, now) {
  const minutes = Math.max(0, Math.round((now - started) / 60_000)), hours = Math.floor(minutes / 60);
  return minutes < 1 ? '剛開' : `開了 ${hours ? `${hours} 小時 ` : ''}${minutes % 60 || !hours ? `${minutes % 60} 分` : ''}`.trim();
}

function row({ id, title, channel, viewers, started }, now) {
  const link = make('a', '', make('b', title), make('span', `${channel}・${since(started, now)}`),
    viewers === null || viewers === undefined ? make('strong', '', make('small', '沒公開人數')) : make('strong', number.format(viewers), make('small', '人在看')));
  link.href = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  return make('li', '', link);
}

function draw({ games, others }, now) {
  $('games').replaceChildren(...games.map(({ title, release, streams }) => make('section', '',
    make('h2', title, make('small', release ? `${release.replaceAll('-', '/')} 發售` : '')), make('ul', '', ...streams.map((stream) => row(stream, now))))));
  if (!games.length) $('games').append(make('p', '現在沒有人在開雷達上的遊戲。'));
  if (!games.length) $('games').lastChild.className = 'none';
  $('others').hidden = !others.length;
  $('others').querySelector('ul').replaceChildren(...others.map((stream) => row(stream, now)));
}

function workings({ problems, tickAt, today, searches, channels, leased, from, now, delayMinutes }) {
  const bad = problems.length > 0;
  $('state').className = bad ? 'bad' : '';
  $('state').textContent = bad ? problems.join('；') : tickAt ? `${clock.format(tickAt)} 更新` : '還沒開始收';
  const within = (limit) => Object.values(today?.delays || {}).reduce((sum, tally) => sum + tally.reduce((n, count, i) => n + (delayMinutes[i] <= limit ? count : 0), 0), 0);
  const timed = within(Infinity) + Object.values(today?.delays || {}).reduce((sum, tally) => sum + tally.at(-1), 0);
  const lines = {
    今天的額度: `${number.format(today?.units || 0)} / 10,000 點，搜尋 ${today?.searches || 0} / 100 次`,
    等通知的頻道: `${number.format(leased)} / ${number.format(channels)}（搜尋找到的 ${number.format((from.search || 0) + (from.sweep || 0))}）`,
    今天看到開台: `${number.format(today?.live || 0)} 場`,
    其中知道多快的: timed ? `${timed} 場，2 分鐘內看到 ${within(2)} 場，10 分鐘內 ${within(10)} 場` : '還沒有',
    播完才發現的: `${today?.missed || 0} 場（播完的共 ${today?.over || 0} 場）`,
    開台當下有收到通知: `${today?.told || 0} 場`,
  };
  $('workings').querySelector('dl').replaceChildren(...Object.entries(lines).flatMap(([name, value]) => [make('dt', name), make('dd', value)]));
}

async function load() {
  if (document.hidden) return;
  try {
    const [live, status] = await Promise.all(['live', 'status'].map(async (path) => { const response = await fetch(path); if (!response.ok) throw new Error(response.status); return response.json(); }));
    draw(live, status.now);
    workings(status);
  } catch {
    $('state').className = 'bad';
    $('state').textContent = '現在讀不到，等一下會自己再試。';
  }
}

load();
setInterval(load, 60_000);
document.addEventListener('visibilitychange', load);
