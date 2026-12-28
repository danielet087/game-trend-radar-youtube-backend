import assert from 'node:assert/strict';
import test from 'node:test';
import { watch } from '../scripts/watch.mjs';

const env = { GITHUB_API_URL: 'https://api.test', GITHUB_REPOSITORY: 'owner/repo', GITHUB_REPOSITORY_OWNER: 'owner', GITHUB_TOKEN: 'secret-token' };

/** One hourly look; `answer` is what the collector's address gives, `issues` what is open on GitHub, `refuse` a method it fails on. */
async function look(answer, issues = [], { refuse, sent = [], token = env.GITHUB_TOKEN } = {}) {
  const lines = [];
  const fetch = async (address, { method = 'GET', body, headers } = {}) => {
    if (address.endsWith('/status')) return answer();
    assert.equal(headers.Authorization, 'Bearer secret-token');
    if (method === 'GET') return Response.json(issues);
    sent.push([method, new URL(address).pathname, JSON.parse(body)]);
    return method === refuse ? new Response('', { status: 502 }) : Response.json({});
  };
  await watch({ fetch, env: { ...env, GITHUB_TOKEN: token }, sleep: async () => {}, log: (line) => lines.push(line) });
  return { sent, text: lines.join('\n') };
}
const says = (problems) => () => Response.json({ problems, channels: 2214 });
const ours = { number: 7, title: 'YouTube 收集出狀況了', user: { type: 'Bot' } };

test('a problem opens one issue for the owner, and no second one', async () => {
  const { sent } = await look(says(['收集程式停了 91 分鐘']));
  const [[method, path, { title, assignees, body }]] = sent;
  assert.deepEqual([sent.length, method, path, title, assignees], [1, 'POST', '/repos/owner/repo/issues', ours.title, ['owner']]);
  assert.match(body, /^- 收集程式停了 91 分鐘\n/);
  assert.deepEqual((await look(says(['收集程式停了 151 分鐘']), [ours])).sent, []);
});

test('all well: nothing is written, and an open issue is closed', async () => {
  const quiet = await look(says([]));
  assert.deepEqual(quiet.sent, []);
  assert.match(quiet.text, /"channels": 2214[^]*一切正常/);
  assert.ok(!quiet.text.includes('secret-token'));
  assert.deepEqual((await look(says([]), [{ ...ours, number: 3, user: { type: 'User' } }, ours])).sent.map(([method, path]) => [method, path]),
    [['PATCH', '/repos/owner/repo/issues/7'], ['POST', '/repos/owner/repo/issues/7/comments']]);
});

test('an issue that could not be closed gets no comment, so the next hour does not repeat it', async () => {
  const sent = [];
  await assert.rejects(look(says([]), [ours], { refuse: 'PATCH', sent }), /GitHub 502 PATCH/);
  assert.deepEqual(sent.map(([method]) => method), ['PATCH']);
});

test('an address that does not answer is a problem, one that was never connected is not', async () => {
  let tries = 0;
  const down = await look(() => { tries += 1; return new Response('', { status: 503 }); });
  assert.equal(tries, 3);
  assert.match(down.sent[0][2].body, /沒有回應（HTTP 503）/);
  assert.match((await look(() => { throw new TypeError('fetch failed'); })).sent[0][2].body, /沒有回應（TypeError）/);
  const never = await look(() => new Response('', { status: 404 }));
  assert.deepEqual([never.sent, never.text], [[], '還沒接上 Cloudflare']);
});

test('without a token it only prints', async () => {
  const { sent, text } = await look(says(['收集程式停了 91 分鐘']), [], { token: null });
  assert.deepEqual(sent, []);
  assert.match(text, /收集程式停了 91 分鐘/);
});
