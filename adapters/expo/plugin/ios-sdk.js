const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveBridgePackage } = require('./bridge-package');
const { fail } = require('./utils');

async function prepareLocalSdk(projectRoot, sdkPath, upstream = resolveBridgePackage().upstream) {
  if (!sdkPath || path.isAbsolute(sdkPath) || /[\r\n\0]/.test(sdkPath)) {
    fail('ios.sdkPath is required for iOS prebuild and must be relative to the Expo project, e.g. vendor/dimina.');
  }
  const projectDirectory = await fs.realpath(projectRoot);
  const sdkDirectory = await fs.realpath(path.resolve(projectDirectory, sdkPath));
  const relativePath = path.relative(projectDirectory, sdkDirectory);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)
      || ['ios', 'android', 'node_modules'].includes(relativePath.split(path.sep)[0])) {
    fail('Keep the Dimina SDK source inside the Expo project, outside generated native folders and node_modules.');
  }

  const sourceRecordPath = path.join(sdkDirectory, 'dimina-source.json');
  try {
    if (!(await fs.lstat(sourceRecordPath)).isFile()) fail('The SDK preparation record must be a regular file, not a symlink.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let gitEntry;
  try { gitEntry = await fs.lstat(path.join(sdkDirectory, '.git')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (gitEntry) {
    const commit = execFileSync('git', ['-C', sdkDirectory, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', timeout: 10_000,
    }).trim();
    if (commit !== upstream.commit) fail(`Expected Dimina commit ${upstream.commit}, found ${commit}.`);
  } else {
    let sourceRecord;
    try { sourceRecord = JSON.parse(await fs.readFile(sourceRecordPath, 'utf8')); } catch {
      fail('SDK source has no Git metadata or preparation record. Run prepare-ios-resources.mjs from the RN package on the pinned clone before uploading to EAS.');
    }
    if (sourceRecord.commit !== upstream.commit || sourceRecord.formatVersion !== 1) {
      fail(`The prepared SDK must reference commit ${upstream.commit}.`);
    }
  }

  const packageManifest = await fs.readFile(path.join(sdkDirectory, 'Package.swift'), 'utf8');
  if (!packageManifest.includes('name: "Dimina"') || !packageManifest.includes('swift-tools-version: 6.0')) {
    fail('ios.sdkPath does not contain the expected official Dimina Swift package.');
  }
  const resourcesDirectory = await fs.realpath(path.join(sdkDirectory, 'iOS/dimina/Resources'));
  if (!resourcesDirectory.startsWith(`${sdkDirectory}${path.sep}`)) fail('SDK resources cannot point outside the SDK source directory.');
  const runtimeDirectory = path.join(resourcesDirectory, 'JsSdk.bundle');
  try {
    if (!(await fs.lstat(runtimeDirectory)).isDirectory()) fail('JsSdk.bundle must be a regular SDK directory, not a symlink.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const runtimeFiles = [];
  for (const filename of ['config.json', 'main.zip']) {
    const sourcePath = path.join(sdkDirectory, 'shared/jssdk', filename);
    if (!(await fs.lstat(sourcePath)).isFile()) fail(`Missing SDK runtime file: ${sourcePath}`);
    const contents = await fs.readFile(sourcePath);
    const destinationPath = path.join(runtimeDirectory, filename);
    try {
      if (!(await fs.lstat(destinationPath)).isFile()) fail(`Runtime destination must be a regular file: ${destinationPath}`);
      if (!contents.equals(await fs.readFile(destinationPath))) {
        fail(`Refusing to overwrite different JSSDK resources: ${destinationPath}`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    runtimeFiles.push({ destinationPath, contents });
  }
  await fs.mkdir(runtimeDirectory, { recursive: true });
  for (const { destinationPath, contents } of runtimeFiles) await fs.writeFile(destinationPath, contents);
  await fs.writeFile(sourceRecordPath, `${JSON.stringify({ formatVersion: 1, commit: upstream.commit }, null, 2)}\n`);
  return sdkDirectory;
}

module.exports = { prepareLocalSdk };
