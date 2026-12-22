import assert from 'node:assert/strict';
import test from 'node:test';
import { changedScope, scopedMatrix, scheduledScope } from './android-ci-scope.mjs';
import { androidAccountMatrix } from './ci-accounts.mjs';

const matrix = androidAccountMatrix('123').include;
/** 选择当前文件影响的原矩阵。
 * @param files - 本轮改变的文件。
 */
const selected = files => scopedMatrix(matrix, changedScope(files, false));
test('文档及独立本机测试不启动模拟器', () => {
  assert.deepEqual(selected(['docs/business-network.md', 'android/game-room.test.mjs', 'android/test_game_session.py']), []);
});
test('固定测试入口和语言基准选择该范围，仍保留原分片和账号', () => {
  assert.deepEqual(selected(['android/tests/records.spec.ts']), matrix.filter(item => item.group === 'records')
    .map(item => ({ ...item, testFiles: ['android/tests/records.spec.ts'] })));
  assert.deepEqual(selected(['android/tests/auth.spec.ts']), matrix.filter(item => item.group === 'guest' && item.locale === 'en')
    .map(item => ({ ...item, testFiles: ['android/tests/auth.spec.ts'] })));
  assert.deepEqual(selected(['android/tests/games.spec.ts']), matrix.filter(item => ['texas', 'zhajinhua'].includes(item.group))
    .map(item => ({ ...item, testFiles: ['android/tests/games.spec.ts'] })));
  assert.deepEqual(selected(['android/snapshots/android-35-x86_64-720x1280-zh-Hant/example.png']), matrix.filter(item => item.locale === 'zh-Hant'));
  assert.equal(selected(['android/tests/auth.spec.ts', 'android/tests/records.spec.ts']).length, 4);
});
test('共享资源、部署 pin、未知路径和删除保守全量', () => {
  for (const file of ['android/device.ts', 'scripts/prepare-test-account-rooms.mjs',
    'deployments/staging.json', '.github/workflows/android-visual.yml', 'unknown.txt']) {
    assert.equal(selected([file]).length, 35, file);
  }
  assert.equal(scopedMatrix(matrix, changedScope(['docs/business-network.md'], true)).length, 35);
  assert.equal(scopedMatrix(matrix, changedScope([], false)).length, 35);
});

const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: 'new', GITHUB_RUN_ID: '101' };
const fullJobs = [{ name: 'apk', status: 'completed', conclusion: 'success' },
  { name: 'Android full regression', status: 'completed', conclusion: 'failure' }];
const previous = { id: 100, status: 'completed', conclusion: 'failure' };
/** 模拟固定当前提交与对应历史 API，未预期网络调用直接失败。
 * @param options - 控制历史和 master ref。
 */
function api({ sha = 'new', runs = [], jobs = [] } = {}) {
  return endpoint => {
    if (endpoint.includes('/git/ref/heads/master')) return { object: { sha } };
    if (endpoint.includes('/workflows/android-visual.yml/runs?branch=master&head_sha=new')) return { workflow_runs: runs };
    assert.match(endpoint, /\/runs\/100\/jobs\?filter=latest/);
    return { jobs };
  };
}
test('新 SHA 执行全量；被更新覆盖的排队窗口不再执行', () => {
  assert.equal(scopedMatrix(matrix, scheduledScope(env, api())).length, 35);
  assert.deepEqual(scheduledScope(env, api({ sha: 'newer' })), []);
});
test('已实际全量启动不重复；手动局部、空跑、取消和本轮均不计', () => {
  assert.deepEqual(scheduledScope(env, api({ runs: [previous], jobs: fullJobs })), []);
  for (const jobs of [[{ name: 'Android diagnostic regression' }, fullJobs[0]],
    [{ name: 'Android full regression' }, { name: 'apk', status: 'completed', conclusion: 'skipped' }]]) {
    assert.equal(scopedMatrix(matrix, scheduledScope(env, api({ runs: [previous], jobs }))).length, 35);
  }
  assert.equal(scopedMatrix(matrix, scheduledScope(env, api({ runs: [{ ...previous, conclusion: 'cancelled' }, { ...previous, id: 101 }] }))).length, 35);
});
test('API 错误不能视为已通过或跳过', () => {
  assert.throws(() => scheduledScope(env, () => { throw new Error('API error'); }), /API error/);
});
