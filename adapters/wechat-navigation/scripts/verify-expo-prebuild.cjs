const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

async function verify(templateDirectory, sdkRepository) {
  const hostRequire = createRequire(path.resolve(process.cwd(), 'package.json'));
  const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-wechat-mods-')));
  try {
    for (const platform of ['android', 'ios']) await fs.cp(path.join(templateDirectory, platform), path.join(projectRoot, platform), { recursive: true });
    await fs.copyFile(path.join(templateDirectory, 'package.json'), path.join(projectRoot, 'package.json'));
    const snapshots = [];
    for (const packageName of ['react-native-dimina', 'expo-dimina-plugin']) {
      const metadataPath = hostRequire.resolve(`${packageName}/package.json`);
      const original = path.dirname(metadataPath);
      const target = path.join(projectRoot, 'node_modules', packageName);
      await fs.mkdir(target, { recursive: true });
      const resources = packageName === 'react-native-dimina' ? ['package.json', 'upstream.json', 'ios/host'] : ['package.json', 'plugin'];
      for (const resource of resources) await fs.cp(path.join(original, resource), path.join(target, resource), { recursive: true });
      for (const resource of packageName === 'react-native-dimina' ? ['package.json', 'upstream.json'] : ['package.json', 'plugin/android.js', 'plugin/ios.js']) {
        const filename = path.join(original, resource);
        snapshots.push({ filename, sha256: createHash('sha256').update(await fs.readFile(filename)).digest('hex') });
      }
      if (packageName === 'expo-dimina-plugin') {
        const nativeRequire = createRequire(metadataPath);
        await fs.symlink(path.dirname(nativeRequire.resolve('semver/package.json')), path.join(projectRoot, 'node_modules/semver'));
      }
    }
    await fs.mkdir(path.join(projectRoot, 'node_modules/expo'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, 'node_modules/expo/package.json'), JSON.stringify({ name: 'expo', exports: { './config-plugins': './plugins.js' } }));
    await fs.writeFile(path.join(projectRoot, 'node_modules/expo/plugins.js'), `module.exports = require(${JSON.stringify(hostRequire.resolve('@expo/config-plugins'))});`);
    await fs.mkdir(path.join(projectRoot, 'vendor'), { recursive: true });
    // Local Git objects only. The preparers deliberately never depend on dirty checkout files.
    execFileSync('git', ['clone', '--shared', '--no-checkout', path.resolve(sdkRepository), path.join(projectRoot, 'vendor/dimina')], {
      timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const withNavigation = require('../app.plugin.js');
    const plugins = hostRequire('@expo/config-plugins');
    async function compile() {
      const config = withNavigation({ name: 'HelloWorld', slug: 'wechat-navigation', _internal: { projectRoot },
        android: { package: 'dev.dimina.fixture' }, ios: { bundleIdentifier: 'dev.dimina.fixture' } }, {
        android: { sdkPath: 'vendor/dimina' }, ios: { sdkPath: 'vendor/dimina' },
      });
      return plugins.compileModsAsync(config, { projectRoot, platforms: ['android', 'ios'] });
    }
    await compile();
    const sourceFiles = ['android/settings.gradle', 'android/gradle.properties', 'android/build.gradle', 'android/app/build.gradle',
      'ios/HelloWorld.xcodeproj/project.pbxproj', 'ios/HelloWorld/DiminaHostAdapter.swift'];
    const first = await Promise.all(sourceFiles.map(filename => fs.readFile(path.join(projectRoot, filename), 'utf8')));
    await compile();
    const second = await Promise.all(sourceFiles.map(filename => fs.readFile(path.join(projectRoot, filename), 'utf8')));
    assert.deepEqual(second, first, 'Repeated dual-platform mods must be byte-for-byte idempotent.');
    assert.equal(first[0].split('// @generated begin dimina-wechat-navigation').length - 1, 1);
    assert.match(first[1], /DiminaWechatNavigation_manifest=/);
    assert.doesNotMatch(first[1], /DiminaReactNative_sdkSourceManifest=/, 'Ordinary upstream navigation must not select the API 34 exception.');
    assert.match(first[4], /ios-wechat-v1/);
    assert.equal((first[4].match(/isa = XCSwiftPackageProductDependency;/g) || []).length, 1, 'Link exactly one Dimina Swift product.');
    const iosOutput = path.join(projectRoot, '.dimina/wechat-navigation/ios');
    const preparedDirectories = await fs.readdir(iosOutput);
    assert.equal(preparedDirectories.length, 1);
    const preparedIosRoot = path.join(iosOutput, preparedDirectories[0]);
    for (const resource of ['native/wasm/dimina_wasm.cpp', 'native/wasm/include/dimina_wasm.h', 'native/canvas/rle32.h']) {
      assert.ok((await fs.lstat(path.join(preparedIosRoot, resource))).isFile(), 'Retain native bridge includes in the isolated SPM package.');
    }
    for (const snapshot of snapshots) assert.equal(createHash('sha256').update(await fs.readFile(snapshot.filename)).digest('hex'), snapshot.sha256,
      'The existing package resource must remain unchanged.');
    console.log('Pinned Android and iOS SDK preparation, dual-platform native mods, single SPM product and repeated-run idempotence passed.');
    console.log('No iOS SDK compilation, simulator/device run, APK or IPA build was performed.');
  } finally { await fs.rm(projectRoot, { recursive: true, force: true }); }
}

if (require.main === module) {
  const [template, sdkRepository] = process.argv.slice(2);
  if (!template || !sdkRepository) {
    console.error('Usage: node scripts/verify-expo-prebuild.cjs <unpacked-official-expo-template> <local-pinned-sdk-repository>');
    process.exitCode = 1;
  } else {
    let completed = false;
    process.once('beforeExit', () => {
      if (!completed) { console.error('Dual-platform verification did not settle.'); process.exitCode = 1; }
    });
    verify(path.resolve(template), path.resolve(sdkRepository))
      .then(() => { completed = true; })
      .catch(error => { completed = true; console.error(error); process.exitCode = 1; });
  }
}

module.exports = { verify };
