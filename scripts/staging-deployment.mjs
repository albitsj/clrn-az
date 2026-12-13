import { readFileSync } from 'node:fs';

export const legacyReleaseRepository = 'kevinanew/clrn';
const releaseRepositories = new Set([legacyReleaseRepository, 'albitsj/clrn-az']);

/**
 * 校验应用流水线提交的部署记录。
 * @param record - 当前检出提交中的部署 JSON。
 */
export function validateDeployment(record) {
  const match = /^android-staging-([1-9][0-9]{0,8})-([a-f0-9]{12})$/.exec(record?.release_tag);
  if (!validIdentity(record, match) || !validTimestamp(record.deployed_at)) {
    throw new Error('Android staging 部署记录无效或 Release 与应用提交不一致。');
  }
  const { release_repository = legacyReleaseRepository } = record;
  if (!releaseRepositories.has(release_repository)) {
    throw new Error('Android staging 部署记录指定了不受支持的 Release 仓库。');
  }
  return { ...record, release_repository };
}

/**
 * 当前检出提交的部署记录是唯一的 APK 版本来源。
 * @param file - 当前检出提交的 deployments/staging.json 路径。
 */
export function readDeploymentRecord(file) {
  return validateDeployment(JSON.parse(readFileSync(file, 'utf8')));
}

/** Verify the release belongs to the staging application commit.
 * @param record - Deployment record.
 * @param match - Parsed release tag.
 */
function validIdentity(record, match) {
  return record?.environment === 'staging' && /^[a-f0-9]{40}$/.test(record.sha)
    && Boolean(match) && record.sha.startsWith(match[2]);
}

/** Require a parseable deployment time.
 * @param value - Recorded time.
 */
function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
