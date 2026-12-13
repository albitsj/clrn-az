import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDeploymentRecord } from '../scripts/staging-deployment.mjs';
import { packageName, validateRelease, validateBuildInformation, verifyPackage } from './release.mjs';
import { downloadReleaseAssets, readGitHub } from './release-download.mjs';

const directory = fileURLToPath(new URL('./artifacts', import.meta.url));
const deployment = readDeploymentRecord(new URL('../deployments/staging.json', import.meta.url));
if (process.env.GITHUB_ACTIONS === 'true' && !process.env.GH_TOKEN) {
  throw new Error('下载步骤需要把 GitHub Actions 内置 github.token 传入 GH_TOKEN。');
}
// 由 gh 管理认证；自动测试仅在下载步骤注入只读令牌，不将凭据写入产物。
const endpoint = `repos/${deployment.release_repository}/releases/tags/${encodeURIComponent(deployment.release_tag)}`;
const result = JSON.parse(await readGitHub(['api', endpoint]));
const release = validateRelease(result, deployment.release_tag);
await mkdir(directory, { recursive: true });
const temporary = await mkdtemp(join(directory, '.download-'));
try {
  await downloadReleaseAssets(deployment, temporary);
  const information = validateBuildInformation(JSON.parse(await readFile(join(temporary, 'build-info.json'), 'utf8')),
    release, deployment.sha);
  await verifyPackage(join(temporary, packageName), information);
  const cachedRelease = { ...release, release_repository: deployment.release_repository };
  await writeFile(join(temporary, 'release.json'), `${JSON.stringify(cachedRelease, null, 2)}\n`);
  await rm(join(directory, 'current'), { recursive: true, force: true });
  await rename(temporary, join(directory, 'current'));
  console.log(`已验证 ${release.tag_name}，应用提交 ${information.applicationCommit}，SHA-256 ${information.package.sha256}`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
// 路径只包含仓库固定目录，便于本地与自动测试使用同一入口。
console.log(`APK 目录：${join(dirname(fileURLToPath(import.meta.url)), 'artifacts/current')}`);
