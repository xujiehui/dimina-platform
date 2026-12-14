const assert = require('node:assert/strict');
const { lstat, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { IOSConfig, withDangerousMod, withXcodeProject } = require('expo/config-plugins');
const { readBundledPackages } = require('./bundled-packages');

const bundleName = 'DiminaMiniPrograms.bundle';

async function copyBundledPackages(projectRoot, destination) {
  const { catalog, files } = await readBundledPackages(projectRoot);
  const status = await lstat(destination).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (status) {
    assert.ok(status.isDirectory() && !status.isSymbolicLink(), 'Refusing an unsafe native asset directory.');
    const previous = JSON.parse(await readFile(path.join(destination, 'catalog.json'), 'utf8'));
    assert.equal(previous.owner, catalog.owner, 'Refusing to replace unmanaged native assets.');
    await rm(destination, { recursive: true });
  }
  await mkdir(destination, { recursive: true });
  for (const file of files) await writeFile(path.join(destination, file.name), file.content);
}

module.exports = function withMiniPrograms(config) {
  config = withDangerousMod(config, ['android', async (mod) => {
    await copyBundledPackages(mod.modRequest.projectRoot,
      path.join(mod.modRequest.platformProjectRoot, 'app/src/main/assets', bundleName));
    return mod;
  }]);
  return withXcodeProject(config, async (mod) => {
    await copyBundledPackages(mod.modRequest.projectRoot, path.join(mod.modRequest.platformProjectRoot, bundleName));
    IOSConfig.XcodeUtils.ensureGroupRecursively(mod.modResults, 'Resources');
    IOSConfig.XcodeUtils.addResourceFileToGroup({
      filepath: bundleName, groupName: 'Resources', project: mod.modResults, isBuildFile: true,
    });
    return mod;
  });
};

module.exports.copyBundledPackages = copyBundledPackages;
