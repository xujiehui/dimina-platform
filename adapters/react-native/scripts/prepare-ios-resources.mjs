import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const upstream = JSON.parse(await readFile(new URL('../upstream.json', import.meta.url), 'utf8'));
const sdkDirectory = process.argv[2];
if (!sdkDirectory || !isAbsolute(sdkDirectory)) {
  throw new Error('Usage: node scripts/prepare-ios-resources.mjs /absolute/path/to/dimina');
}
const actualCommit = execFileSync('git', ['-C', sdkDirectory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (actualCommit !== upstream.commit) {
  throw new Error(`Expected Dimina ${upstream.commit}, found ${actualCommit}; review API compatibility before updating`);
}

const resourcesDirectory = join(sdkDirectory, 'iOS/dimina/Resources');
if (!(await lstat(resourcesDirectory)).isDirectory()) {
  throw new Error('The official iOS SDK resources directory is missing');
}
const destinationDirectory = join(resourcesDirectory, 'JsSdk.bundle');
await mkdir(destinationDirectory, { recursive: true });
for (const filename of ['config.json', 'main.zip']) {
  const sourcePath = join(sdkDirectory, 'shared/jssdk', filename);
  if (!(await lstat(sourcePath)).isFile()) {
    throw new Error(`Missing official runtime resource: ${sourcePath}`);
  }
  await copyFile(sourcePath, join(destinationDirectory, filename));
}
// EAS archives generally omit nested .git directories. Keep an explicit source
// declaration so prebuild can check the pinned revision without network access.
await writeFile(join(sdkDirectory, 'dimina-source.json'), `${JSON.stringify({
  formatVersion: 1,
  commit: actualCommit,
}, null, 2)}\n`);
console.log(`Prepared the official JSSDK resources in ${destinationDirectory}`);
console.log('Add this local Dimina Swift package to the app target. Business packages are installed separately.');
