const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const packageManifest = require('../package.json');

async function verifyPackages() {
  const [bridgeArchive, expoArchive, pnpmScript = process.env.npm_execpath] = process.argv.slice(2);
  if (!bridgeArchive || !expoArchive || !pnpmScript) {
    throw new Error('Usage: node scripts/verify-packages.cjs /absolute/rn.tgz /absolute/expo.tgz /absolute/pnpm.cjs');
  }
  const bridgeFiles = execFileSync('tar', ['-tzf', path.resolve(bridgeArchive)], { encoding: 'utf8' }).split('\n');
  const expoFiles = execFileSync('tar', ['-tzf', path.resolve(expoArchive)], { encoding: 'utf8' }).split('\n');
  assert.ok(!bridgeFiles.some(filename => /^package\/(?:plugin\/|app\.plugin\.js$|EXPO\.md$)/.test(filename)),
    'The React Native archive must not contain Expo code');
  assert.ok(!expoFiles.some(filename => /^package\/(?:android\/|ios\/|lib\/|upstream\.json$)/.test(filename)),
    'The Expo archive must not duplicate native runtime or SDK metadata');

  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-separate-packages-'));
  try {
    await fs.writeFile(path.join(projectDirectory, 'pnpm-workspace.yaml'), 'packages:\n  - .\nautoInstallPeers: false\n');
    await fs.writeFile(path.join(projectDirectory, 'package.json'), JSON.stringify({
      name: 'dimina-detached-consumer', private: true,
      dependencies: {
        'react-native-dimina': `file:${path.resolve(bridgeArchive)}`,
        'expo-dimina-plugin': `file:${path.resolve(expoArchive)}`,
        '@expo/config-plugins': packageManifest.devDependencies['@expo/config-plugins'],
      },
    }, null, 2));
    execFileSync(process.execPath, [path.resolve(pnpmScript), 'install', '--offline', '--ignore-scripts', '--reporter=append-only'], {
      cwd: projectDirectory, stdio: 'inherit', timeout: 120_000,
    });
    const verification = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const expoDirectory = path.dirname(require.resolve('expo-dimina-plugin/package.json'));
      const bridgeManifest = require('react-native-dimina/package.json');
      assert.ok(!Object.keys({ ...bridgeManifest.dependencies, ...bridgeManifest.peerDependencies,
        ...bridgeManifest.devDependencies }).some(name => /expo/.test(name)));
      const { resolveBridgePackage } = require(path.join(expoDirectory, 'plugin/bridge-package'));
      const bridge = resolveBridgePackage(process.cwd());
      assert.ok(fs.realpathSync(bridge.packageDirectory).startsWith(fs.realpathSync(process.cwd()) + path.sep));
      assert.ok(fs.readFileSync(bridge.hostAdapterPath, 'utf8').includes('DiminaHostAdapter'));
      const withDimina = require('expo-dimina-plugin/app.plugin');
      const config = withDimina({ name: 'Detached', slug: 'detached', _internal: { projectRoot: process.cwd() } },
        { ios: { sdkPath: 'vendor/dimina' } });
      assert.ok(config.mods.android.gradleProperties);
      assert.ok(config.mods.ios.xcodeproj);
      const defaultCoordinate = require(path.join(expoDirectory, 'plugin/options')).normalizeOptions({}, bridge.upstream).android.sdkCoordinate;
      assert.equal(defaultCoordinate, bridge.upstream.android.mavenCoordinate);
      console.log('Detached installation: Expo entry, host RN peer, metadata and Swift assets resolve from the installed archives.');
    `;
    execFileSync(process.execPath, ['-e', verification], { cwd: projectDirectory, stdio: 'inherit' });
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
}

verifyPackages().catch(error => { console.error(error); process.exitCode = 1; });
