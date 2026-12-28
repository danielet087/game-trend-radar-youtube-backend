// Once an hour, started from game-trend-radar-twitch-backend: is the collector still running? If not, it opens one issue
// there in the owner's name, and GitHub mails him. The issue closes by itself when all is well again. Without a token it
// only prints. Everything printed here is public: only our own workings.
import { fileURLToPath } from 'node:url';

const PAGE = 'https://game-trend-radar-youtube-backend.gametrend.workers.dev';
const TITLE = 'YouTube 收集出狀況了';

/** What the collector says about itself. Null while it is not on Cloudflare yet. */
async function status(fetch, sleep) {
  let reason;
  for (const wait of [0, 20, 60]) {
    await sleep(wait * 1000);
    try {
      const response = await fetch(`${PAGE}/status`, { signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) return null;
      if (response.ok) return await response.json();
      reason = `HTTP ${response.status}`;
    } catch (error) { reason = error.name; }
  }
  return { problems: [`收集程式的網址沒有回應（${reason}）`] };
}

export async function watch({ fetch = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log, env = process.env } = {}) {
  const found = await status(fetch, sleep);
  if (!found) return log('還沒接上 Cloudflare');
  const { problems, ...rest } = found;
  log(JSON.stringify(rest, null, 1));
  log(problems.length ? problems.join('\n') : '一切正常');
  if (!env.GITHUB_TOKEN) return;

  const github = async (path, method = 'GET', body) => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues${path}`, { method, body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error(`GitHub ${response.status} ${method} issues${path}`);
    return response.json();
  };
  const open = (await github('?state=open&per_page=100')).find((issue) => issue.title === TITLE && issue.user.type === 'Bot');
  if (problems.length && !open) {
    await github('', 'POST', { title: TITLE, assignees: [env.GITHUB_REPOSITORY_OWNER],
      body: `${problems.map((problem) => `- ${problem}`).join('\n')}\n\n現在的狀況：${PAGE}\n\n恢復正常後，這一張會自己關掉。` });
  }
  if (!problems.length && open) {
    // Closed first: were it the other way round, a failure to close would bring the same comment again every hour.
    await github(`/${open.number}`, 'PATCH', { state: 'closed' });
    await github(`/${open.number}/comments`, 'POST', { body: '恢復正常了。' });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await watch();
