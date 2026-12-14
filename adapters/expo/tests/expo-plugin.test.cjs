const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { normalizeOptions } = require('../plugin/options');
const { registerHostInAppDelegate } = require('../plugin/app-delegate');
const { prepareLocalSdk } = require('../plugin/ios-sdk');
const { resolveBridgePackage } = require('../plugin/bridge-package');
const { writeGeneratedFile } = require('../plugin/utils');
const upstream = require('react-native-dimina/upstream.json');

async function installBridgeFixture(projectDirectory, manifestOverrides = {}) {
  const installedManifestPath = require.resolve('react-native-dimina/package.json');
  const installedManifest = JSON.parse(await fs.readFile(installedManifestPath, 'utf8'));
  const installedPackageDirectory = path.dirname(installedManifestPath);
  const fixtureDirectory = path.join(projectDirectory, 'node_modules/react-native-dimina');
  await fs.mkdir(fixtureDirectory, { recursive: true });
  await fs.writeFile(path.join(fixtureDirectory, 'package.json'), JSON.stringify({ ...installedManifest, ...manifestOverrides }));
  // Only copy the published integration contract, never load the RN runtime.
  for (const resourcePath of ['upstream.json', 'ios/host']) {
    await fs.cp(path.join(installedPackageDirectory, resourcePath), path.join(fixtureDirectory, resourcePath), { recursive: true });
  }
  return fixtureDirectory;
}

test('Expo options preserve opt-out and reject unsafe or ambiguous build configuration', () => {
  assert.deepEqual(normalizeOptions({ android: false, ios: false }), { android: false, ios: false });
  assert.equal(normalizeOptions().android.kotlinVersion, upstream.android.minimumKotlinCompilerVersion);
  assert.equal(normalizeOptions().android.arm64Only, true);
  for (const options of [
    { android: { sdkCoordinate: 'example:dimina:+' } },
    { android: { sdkCoordinate: 'example:dimina:latest.release' } },
    { android: { mavenRepository: 'https://user:password@example.com' } },
    { android: { mavenRepository: 'https://example.com/$secret' } },
    { android: { kotlinVersion: '1.9.24' } },
    { android: { arm64Only: 'false' } },
    { ios: { sdkPath: '' } },
    { ios: { unknownOption: true } },
  ]) assert.throws(() => normalizeOptions(options), /Dimina Expo/);
});

test('Swift and Objective-C startup registration is idempotent and precedes RN startup', () => {
  const templates = [
    { language: 'swift', contents: `import Expo\nclass AppDelegate: ExpoAppDelegate {
  override func application(_ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    let delegate = ReactNativeDelegate()
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}`, startup: 'let delegate', call: 'RNDiminaHostRegistry.registerHost' },
    { language: 'objcpp', contents: `#import "AppDelegate.h"\n@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  self.moduleName = @"main";
  return [super application:application didFinishLaunchingWithOptions:launchOptions];
}
@end`, startup: 'self.moduleName', call: '[RNDiminaHostRegistry registerHost:' },
  ];
  for (const { language, contents, startup, call } of templates) {
    const firstPass = registerHostInAppDelegate(contents, language);
    assert.equal(registerHostInAppDelegate(firstPass, language), firstPass);
    assert.ok(firstPass.indexOf(call) < firstPass.indexOf(startup));
    assert.ok(firstPass.includes('return '));
    assert.equal(firstPass.split(call).length - 1, 1);
  }
  assert.throws(() => registerHostInAppDelegate('class CustomAppDelegate {}', 'swift'), /Cannot identify/);
  assert.throws(() => registerHostInAppDelegate('RNDiminaHostRegistry.registerHost(customHost)', 'swift'), /manual registration/);
});

async function writeSdkFixture(projectDirectory, commit = upstream.commit) {
  const sdkDirectory = path.join(projectDirectory, 'vendor/dimina');
  await fs.mkdir(path.join(sdkDirectory, 'shared/jssdk'), { recursive: true });
  await fs.mkdir(path.join(sdkDirectory, 'iOS/dimina/Resources/JsSdk.bundle'), { recursive: true });
  await fs.writeFile(path.join(sdkDirectory, 'dimina-source.json'), JSON.stringify({ formatVersion: 1, commit }));
  await fs.writeFile(path.join(sdkDirectory, 'Package.swift'), '// swift-tools-version: 6.0\nlet package = Package(name: "Dimina")\n');
  await fs.writeFile(path.join(sdkDirectory, 'shared/jssdk/config.json'), '{"versionCode":90}');
  await fs.writeFile(path.join(sdkDirectory, 'shared/jssdk/main.zip'), 'runtime fixture, not a real SDK');
  return sdkDirectory;
}

test('local SPM preparation handles EAS source records and refuses different existing runtime files', async () => {
  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-sdk-'));
  try {
    const sdkDirectory = await writeSdkFixture(projectDirectory);
    assert.equal(await prepareLocalSdk(projectDirectory, 'vendor/dimina'), await fs.realpath(sdkDirectory));
    assert.equal(await prepareLocalSdk(projectDirectory, 'vendor/dimina'), await fs.realpath(sdkDirectory));
    const destinationPath = path.join(sdkDirectory, 'iOS/dimina/Resources/JsSdk.bundle/main.zip');
    assert.equal(await fs.readFile(destinationPath, 'utf8'), 'runtime fixture, not a real SDK');
    await fs.writeFile(destinationPath, 'custom runtime');
    await assert.rejects(() => prepareLocalSdk(projectDirectory, 'vendor/dimina'), /Refusing to overwrite/);
    assert.equal(await fs.readFile(destinationPath, 'utf8'), 'custom runtime');
    await fs.writeFile(path.join(sdkDirectory, 'dimina-source.json'), JSON.stringify({ formatVersion: 1, commit: 'wrong-commit' }));
    await assert.rejects(() => prepareLocalSdk(projectDirectory, 'vendor/dimina'), /prepared SDK must reference/);
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});

test('SDK paths cannot escape the project or be placed in prebuild-clean output folders', async () => {
  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-path-'));
  const outsideDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-outside-'));
  try {
    await fs.mkdir(path.join(projectDirectory, 'ios/sdk'), { recursive: true });
    await fs.symlink(outsideDirectory, path.join(projectDirectory, 'outside-sdk'));
    for (const sdkPath of [undefined, outsideDirectory, 'ios/sdk', 'outside-sdk']) {
      await assert.rejects(() => prepareLocalSdk(projectDirectory, sdkPath), /Dimina Expo/);
    }
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
    await fs.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('generated Swift source can be refreshed without overwriting unmanaged host files', async () => {
  const fixtureDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-generated-'));
  try {
    const filename = path.join(fixtureDirectory, 'DiminaHostAdapter.swift');
    await writeGeneratedFile(filename, 'first generation');
    await writeGeneratedFile(filename, 'second generation');
    assert.match(await fs.readFile(filename, 'utf8'), /second generation$/);
    await fs.writeFile(filename, 'user-managed source');
    await assert.rejects(() => writeGeneratedFile(filename, 'replacement'), /unmanaged file/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'user-managed source');
  } finally {
    await fs.rm(fixtureDirectory, { recursive: true, force: true });
  }
});

test('the plugin loads without the RN runtime and registers mods on old and new Expo APIs', () => {
  assert.equal(typeof require('../app.plugin'), 'function');
  const { createDiminaPlugin } = require('../plugin');
  for (const apiName of ['expo-plugins-legacy', '@expo/config-plugins']) {
    const withDimina = createDiminaPlugin(require(apiName));
    const config = withDimina({ name: 'Fixture', slug: 'fixture' }, { ios: false });
    assert.ok(config.mods.android.gradleProperties);
    assert.ok(!config.mods.ios);
    const disabledConfig = withDimina({ name: 'Fixture', slug: 'fixture' }, { android: false, ios: false });
    assert.ok(!disabledConfig.mods);
  }
});

test('the app.plugin entry resolves Config Plugins from the Expo host instead of the adapter toolchain', async () => {
  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-host-api-'));
  try {
    const expoDirectory = path.join(projectDirectory, 'node_modules/expo');
    await fs.mkdir(expoDirectory, { recursive: true });
    await fs.writeFile(path.join(projectDirectory, 'package.json'), '{"name":"expo-host-fixture"}');
    await fs.writeFile(path.join(expoDirectory, 'package.json'), '{"name":"expo","exports":{"./config-plugins":"./config-plugins.js"}}');
    await fs.writeFile(path.join(expoDirectory, 'config-plugins.js'),
      `module.exports = require(${JSON.stringify(require.resolve('expo-plugins-legacy'))});`);
    await installBridgeFixture(projectDirectory);
    assert.equal(require('../plugin/expo-api')(projectDirectory), require('expo-plugins-legacy'));
    const config = require('../app.plugin')({
      name: 'Fixture', slug: 'fixture', _internal: { projectRoot: projectDirectory },
    }, { ios: false });
    assert.ok(config.mods.android.gradleProperties);
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});

test('host bridge resolution rejects missing or incompatible RN instead of using the Expo development dependency', async () => {
  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-host-bridge-'));
  try {
    await fs.writeFile(path.join(projectDirectory, 'package.json'), '{"name":"expo-host-fixture"}');
    assert.throws(() => resolveBridgePackage(projectDirectory), /Install react-native-dimina in the Expo project/);
    await installBridgeFixture(projectDirectory, { version: '0.2.0' });
    assert.throws(() => resolveBridgePackage(projectDirectory),
      /requires react-native-dimina >=0\.1\.0 <0\.2\.0; found 0\.2\.0\./);
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});

test('host bridge resolution uses the installed host path and metadata for a different compatible RN version', async () => {
  const projectDirectory = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-host-version-'));
  try {
    await fs.writeFile(path.join(projectDirectory, 'package.json'), '{"name":"expo-host-fixture"}');
    const developmentBridge = resolveBridgePackage();
    const hostVersion = developmentBridge.version === '0.1.1' ? '0.1.2' : '0.1.1';
    const fixtureDirectory = await installBridgeFixture(projectDirectory, { version: hostVersion });
    const hostPackageDirectory = await fs.realpath(fixtureDirectory);
    const hostUpstream = { ...upstream, commit: `${upstream.commit}-host-fixture` };
    await fs.writeFile(path.join(fixtureDirectory, 'upstream.json'), JSON.stringify(hostUpstream));
    const hostBridge = resolveBridgePackage(projectDirectory);
    assert.equal(hostBridge.packageDirectory, hostPackageDirectory);
    assert.notEqual(hostBridge.packageDirectory, developmentBridge.packageDirectory);
    assert.equal(hostBridge.version, hostVersion);
    assert.deepEqual(hostBridge.upstream, hostUpstream);
    assert.equal(hostBridge.hostAdapterPath, path.join(hostPackageDirectory, 'ios/host/DiminaHostAdapter.swift'));
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});

test('Android properties preserve higher versions, unrelated flags and opt-out architectures', () => {
  const { transformGradleProperties } = require('../plugin/android');
  const options = normalizeOptions({ android: { arm64Only: false } }).android;
  const properties = [
    { type: 'property', key: 'android.kotlinVersion', value: '2.5.0' },
    { type: 'property', key: 'newArchEnabled', value: 'false' },
    { type: 'property', key: 'reactNativeArchitectures', value: 'arm64-v8a,x86_64' },
  ];
  const transformed = transformGradleProperties(properties, options);
  assert.deepEqual(transformGradleProperties(transformed, options), transformed);
  assert.ok(transformed.some(property => property.key === 'android.kotlinVersion' && property.value === '2.5.0'));
  assert.ok(transformed.some(property => property.key === 'newArchEnabled' && property.value === 'false'));
  assert.ok(transformed.some(property => property.key === 'reactNativeArchitectures' && property.value.includes('x86_64')));
});

test('central Gradle repositories are patched in the dependency scope, not pluginManagement', () => {
  const { transformSettingsGradle, transformProjectBuildGradle } = require('../plugin/android');
  const options = normalizeOptions().android;
  const settings = `pluginManagement { repositories { google() } }
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories { google() }
}`;
  const transformed = transformSettingsGradle(settings, options);
  assert.equal(transformSettingsGradle(transformed, options), transformed);
  assert.ok(transformed.indexOf('dimina-android-repositories') > transformed.indexOf('dependencyResolutionManagement'));
  const rootBuild = `buildscript {
  dependencies {
    classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')
  }
}
apply plugin: 'expo-root-project'
`;
  const generatedRoot = transformProjectBuildGradle(rootBuild, settings, options);
  assert.equal(transformProjectBuildGradle(generatedRoot, transformed, options), generatedRoot);
  assert.ok(!generatedRoot.includes('allprojects'));
  assert.ok(generatedRoot.includes('kotlin-gradle-plugin:${findProperty(\'android.kotlinVersion\')}'));
  assert.ok(generatedRoot.includes('Math.max(26'));
  assert.throws(() => transformSettingsGradle(settings, options, 'kotlin'), /Kotlin DSL/);
  assert.throws(() => transformSettingsGradle('dependencyResolutionManagement { }', options), /direct repositories/);
});
