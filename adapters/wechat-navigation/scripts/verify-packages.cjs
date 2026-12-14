const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { execFileSync } = require('node:child_process');
const metadata = require('../package.json');

async function verifyPackages() {
  const [navigationArchive, bridgeArchive, expoArchive, pnpmEntry] = process.argv.slice(2);
  if (![navigationArchive, bridgeArchive, expoArchive, pnpmEntry].every(Boolean)) {
    throw new Error('Usage: node scripts/verify-packages.cjs <navigation.tgz> <rn.tgz> <expo.tgz> <pnpm.cjs>');
  }
  const archiveFiles = execFileSync('tar', ['-tzf', path.resolve(navigationArchive)], { encoding: 'utf8' }).split('\n');
  for (const filename of ['app.plugin.js', 'scripts/prepare-sdk.cjs', 'scripts/prepare-ios-sdk.cjs',
    'scripts/ios-navigation-style.cjs', 'scripts/prepare-android-sdk.cjs', 'scripts/android-navigation-style.cjs',
    'android/verify-navigation-sdk.gradle', 'upstream.json', 'LICENSE']) {
    assert.ok(archiveFiles.includes(`package/${filename}`), `Missing published resource: ${filename}`);
  }
  assert.ok(!archiveFiles.some(filename => /\.(?:kt|swift|java|mm)$/.test(filename)), 'Do not ship a second native bridge or vendored SDK.');
  const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-navigation-detached-')));
  try {
    await fs.writeFile(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'detached-navigation-host', private: true,
      dependencies: {
        'dimina-wechat-navigation': `file:${path.resolve(navigationArchive)}`,
        'react-native-dimina': `file:${path.resolve(bridgeArchive)}`,
        'expo-dimina-plugin': `file:${path.resolve(expoArchive)}`,
        '@expo/config-plugins': metadata.devDependencies['@expo/config-plugins'],
      } }));
    await fs.writeFile(path.join(projectRoot, 'pnpm-workspace.yaml'), 'packages:\n  - .\nautoInstallPeers: false\n');
    execFileSync(process.execPath, [path.resolve(pnpmEntry), 'install', '--offline', '--ignore-scripts', '--reporter=append-only'], {
      cwd: projectRoot, stdio: 'inherit', timeout: 180_000,
    });
    execFileSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const navigationRoot = path.dirname(require.resolve('dimina-wechat-navigation/package.json'));
      const bridgeRoot = path.dirname(require.resolve('react-native-dimina/package.json'));
      const expoRoot = path.dirname(require.resolve('expo-dimina-plugin/package.json'));
      assert.equal(typeof require('dimina-wechat-navigation').prepareSdk, 'function');
      assert.equal(typeof require('dimina-wechat-navigation/app.plugin.js'), 'function');
      assert.equal(fs.existsSync(path.join(bridgeRoot, 'scripts/prepare-android-sdk.cjs')), false,
        'The baseline RN package must not contain navigation preparation.');
      const normalize = require(path.join(expoRoot, 'plugin/options.js')).normalizeOptions;
      assert.equal(normalize({ios:false}).android.kotlinVersion, '2.4.20');
      assert.throws(() => normalize({android:{navigationStyle:'wechat'},ios:false}), /Unknown android option/);
      assert.ok(!fs.existsSync(path.join(process.cwd(), '.dimina')), 'Loading package entry points must not prepare SDKs.');
      console.log('Detached installation resolves the new enhancement and unchanged baseline packages without loading RN runtime.');
    `], { cwd: projectRoot, stdio: 'inherit', timeout: 60_000 });
  } finally { await fs.rm(projectRoot, { recursive: true, force: true }); }
}

verifyPackages().catch(error => { console.error(error); process.exitCode = 1; });
