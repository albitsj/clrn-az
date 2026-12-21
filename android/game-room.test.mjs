import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { prepareGameAccount } = require('./game-room.ts');
const account = { userId: '11111111-2222-4333-8444-555555555555', username: 'visual-fixture', authorization: 'Bearer fixture' };
const houseId = '22222222-2222-4333-8444-555555555555';
const wallet = `/v10/wallet/${account.userId}`;
const house = `/v10/house/user/${account.userId}`;
const list = '/v2/building/rooms';
const la = 'https://69.us-la.api.staging.laiwan.shafayouxi.com';
const tokyo = 'https://65.jp-tokyo.api.staging.laiwan.shafayouxi.com';
const results = {
  [wallet]: { currencies: [{ code: 'diamond', balance: '60' }] },
  [house]: { house_id: houseId, user_id: account.userId },
  [list]: [],
};

/** 真实 CI 的两次独立选线顺序：第一次选 LA，再次发现时选择 Tokyo。
 * @param url - 当前模拟请求地址。
 * @param state - 元数据请求计数。
 */
function selection(url, state) {
  if (url.pathname === '/node/v1/status') return Response.json({ server_load: 'normal' });
  if (url.pathname === '/public/v13/metadata/servers') return discover(state);
}

/** 仅在离线传输替身中固定两次发现的候选顺序。
 * @param state - 元数据请求计数。
 */
function discover(state) {
  const node = ++state.discoveries === 1 ? la : tokyo;
  return Response.json({ ok: true, result: { servers: { [new URL(node).host]: '127.0.0.1' } } });
}

/** 模拟已核对钱包的节点可准备房间，另一次独立选线可能拒绝同一认证。
 * @param url - 当前实际调用的地址。
 * @param reject - 是否强制房间接口认证失败。
 */
function unauthorized(url, reject) {
  return url.pathname === house && (reject || url.origin === tokyo);
}

/** 只替换 Node 传输边界；业务 SDK、会话验证、接口策略和清理均执行生产实现。
 * @param context - Node 测试上下文。
 * @param reject - 首个已校验节点是否仍拒绝房间接口。
 */
function mockNetwork(context, reject = false) {
  const state = { discoveries: 0, requests: [] };
  context.mock.method(globalThis, 'fetch', async (rawUrl, options) => {
    const url = new URL(rawUrl);
    const response = selection(url, state);
    if (response) {
      assert.equal(options.headers.Authorization, undefined);
      return response;
    }
    assert.equal(options.headers.Authorization, account.authorization);
    state.requests.push([url.origin, url.pathname]);
    if (unauthorized(url, reject)) return new Response('fixture auth rejected', { status: 401 });
    return Response.json({ ok: true, result: results[url.pathname] });
  });
  return state;
}

test('同一账号连续准备余额和房间时复用已认证成功的 Node 选线', async context => {
  const state = mockNetwork(context);
  await prepareGameAccount(account);
  assert.equal(state.discoveries, 1);
  assert.deepEqual(state.requests, [[la, wallet], [la, house], [la, list]]);
});

test('已核对余额的节点真正拒绝房间认证时仍然只发送一次并失败', async context => {
  const state = mockNetwork(context, true);
  await assert.rejects(prepareGameAccount(account), /auth; attempts=1; HTTP 401/);
  assert.equal(state.discoveries, 1);
  assert.deepEqual(state.requests, [[la, wallet], [la, house]]);
});
