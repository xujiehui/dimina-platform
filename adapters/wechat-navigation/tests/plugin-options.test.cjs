const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { normalizeOptions, withWechatNavigation, preparePlatform } = require('../plugin/index.cjs');

test('the enhancement is explicit and rejects paths that could mutate installed or generated inputs', () => {
  const options = { android: { sdkPath: 'vendor/dimina' }, ios: { sdkPath: 'vendor/dimina' } };
  assert.deepEqual(normalizeOptions(options), options);
  for (const sdkPath of ['.', '..', '../dimina', '/tmp/sdk', 'C:/sdk', 'vendor/../sdk',
    'Android/sdk', 'IOS/sdk', 'node_modules/dimina', 'vendor/Node_Modules/sdk', 'vendor/$sdk', 'vendor/line\nbreak', 'vendor\\sdk']) {
    assert.throws(() => normalizeOptions({ android: { sdkPath }, ios: false }), /sdkPath/);
    assert.throws(() => normalizeOptions({ ios: { sdkPath }, android: false }), /sdkPath/);
  }
  assert.throws(() => normalizeOptions({ android: { sdkPath: 'vendor/dimina', kotlinVersion: '2.0.21-Beta' }, ios: false }), /stable Kotlin/);
  assert.throws(() => normalizeOptions({ android: { sdkPath: 'vendor/dimina', sdkCoordinate: 'custom:sdk:1' }, ios: false }), /Invalid android/);
  const disabled = {};
  assert.equal(withWechatNavigation(disabled, { android: false, ios: false }), disabled,
    'Disabling both platforms cannot resolve dependencies or mutate native configuration.');
});

test('the enhancement has no checkout fallback and refuses symlinked project SDKs', async context => {
  const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'dimina-navigation-options-')));
  context.after(() => fs.rm(projectRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(projectRoot, 'vendor/dimina'), { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'package.json'), '{}');
  assert.throws(() => withWechatNavigation({ _internal: { projectRoot } }, { android: { sdkPath: 'vendor/dimina' }, ios: false }),
    /Install react-native-dimina/);
  await fs.symlink(path.join(projectRoot, 'vendor/dimina'), path.join(projectRoot, 'vendor/linked'));
  await assert.rejects(preparePlatform(projectRoot, 'ios', { sdkPath: 'vendor/linked' }), /symlinks/);
});

test('Expo registration rejects duplicate base-plugin wiring and is itself run-once without preparing a source', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const options = { android: { sdkPath: 'vendor/not-prepared-yet' }, ios: false };
  assert.throws(() => withWechatNavigation({ _internal: { projectRoot }, plugins: ['expo-dimina-plugin'] }, options),
    /separate expo-dimina-plugin entry/);
  const config = withWechatNavigation({ _internal: { projectRoot }, name: 'Fixture', slug: 'fixture' }, options);
  assert.ok(config.mods.android.settingsGradle);
  assert.equal(withWechatNavigation(config, options), config);
});
