import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubJson, githubPages } from './android-ci-github.mjs';

const all = [{ group: 'all', locale: 'all' }];
const specs = new Map([
  ['auth', [['guest', 'en']]],
  ['launch-branding', [['guest', 'all']]],
  ['launch-pages', [['guest', 'all']]],
  ['network-selection', [['guest', 'en']]],
  ['animation-assets', [['guest', 'en']]],
  ['club-rooms-populated', [['social', 'all']]],
  ['club-search-results', [['social', 'all']]],
  ['club-skeleton-animation', [['social', 'en']]],
  ['slot-animation', [['social', 'en']]],
  ['records', [['records', 'all']]],
  ['games', [['texas', 'all'], ['zhajinhua', 'all']]],
  ['animation-transitions', ['guest', 'account', 'social', 'rooms'].map(group => [group, 'en'])],
  ['parity', ['guest', 'account', 'social', 'rooms', 'wallet-help'].map(group => [group, 'all'])],
]);

/** 只缩小已明确隔离的路径；未知、删除及共享运行代码保守全量。
 * @param files - 固定 PR 合并提交相对事件 base 的文件列表。
 * @param deleted - 是否包含删除文件。
 */
export function changedScope(files, deleted) {
  if (deleted || !Array.isArray(files) || !files.length) return all;
  const selected = new Map();
  for (const file of files) {
    const scope = fileScope(file);
    if (scope === all) return all;
    for (const item of scope) selected.set(JSON.stringify(item), item);
  }
  return [...selected.values()];
}

/** 仅单元测试及文档不需要模拟器；快照按其目录中的运行语言选择。
 * @param file - 仓库相对路径。
 */
function fileScope(file) {
  if (/^(?:docs\/.*\.md|README\.md|android\/[^/]+\.md)$/.test(file)
    || /\.test\.(?:mjs|cjs|js|ts|mts|cts)$/.test(file) || /(?:^|\/)test_[^/]+\.py$/.test(file)) return [];
  const spec = /^android\/tests\/([^/]+)\.spec\.ts$/.exec(file);
  if (spec && specs.has(spec[1])) return specs.get(spec[1]).map(([group, locale]) => ({ group, locale, file }));
  const snapshot = /^android\/snapshots\/android-35-x86_64-720x1280-(en|zh-Hans|zh-Hant)\/[^/]+\.png$/.exec(file);
  if (snapshot) return [{ group: 'all', locale: snapshot[1] }];
  return all;
}

/** 从完整账号矩阵中选择对应当前范围，保留固定分片账号偏移。
 * @param matrix - 原有完整矩阵。
 * @param selection - 当前 PR 路径映射的组与语言。
 */
export function scopedMatrix(matrix, selection) {
  return matrix.flatMap(item => {
    const matches = selection.filter(({ group, locale }) =>
      (group === 'all' || item.group === group) && (locale === 'all' || item.locale === locale));
    if (!matches.length) return [];
    if (matches.some(match => !match.file)) return [item];
    return [{ ...item, testFiles: [...new Set(matches.map(match => match.file))] }];
  });
}

/** 只在当前 master 未实际启动过完整比较的情况下执行定时窗口。
 * @param environment - 固定运行的 GitHub 环境。
 * @param request - 可替换的只读 API。
 */
export function scheduledScope(environment, request = githubJson) {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_RUN_ID: id } = environment;
  const ref = request(`repos/${repository}/git/ref/heads/master`);
  if (ref.object.sha !== sha) return [];
  const prefix = `repos/${repository}/actions`;
  const runs = githubPages(`${prefix}/workflows/android-visual.yml/runs?branch=master&head_sha=${sha}`, 'workflow_runs', request);
  const candidates = runs.filter(run => String(run.id) !== id && run.event !== 'pull_request' && run.status === 'completed' && run.conclusion !== 'cancelled');
  return candidates.some(run => wasFullRun(prefix, run, request)) ? [] : all;
}

/** 完整门禁名称与实际 APK 下载阶段均存在才算启动过全量。
 * @param prefix - Actions API 路径。
 * @param run - 历史运行。
 * @param request - 只读 API。
 */
function wasFullRun(prefix, run, request) {
  const jobs = githubPages(`${prefix}/runs/${run.id}/jobs?filter=latest`, 'jobs', request);
  return jobs.some(job => job.name === 'Android full regression')
    && jobs.some(job => job.name === 'apk' && job.status === 'completed' && !['skipped', 'cancelled'].includes(job.conclusion));
}

/** 定时窗口仅允许 master 完整比较。
 * @param env - 工作流输入和运行 ref。
 */
function validateScheduledInput(env) {
  const full = env.GITHUB_REF === 'refs/heads/master' && env.CI_ANDROID_GROUP === 'all'
    && env.CI_ANDROID_LOCALE === 'all' && !env.CI_ANDROID_FILTER && env.CI_ANDROID_MODE === 'compare';
  if (!full) throw new Error('定时回归仅允许 master 全量比较');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (env.CI_ANDROID_SCHEDULED === 'true') validateScheduledInput(env);
  const selection = env.GITHUB_EVENT_NAME === 'pull_request'
    ? changedScope(JSON.parse(env.CI_ANDROID_FILES), env.CI_ANDROID_DELETED === 'true')
    : env.CI_ANDROID_SCHEDULED === 'true' ? scheduledScope(env) : all;
  appendFileSync(env.GITHUB_OUTPUT, `selection=${JSON.stringify(selection)}\nrun-visual=${selection.length > 0}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `## Android 回归选择\n\n${selection.length ? JSON.stringify(selection) : '本轮无需模拟器回归'}\n`);
}
