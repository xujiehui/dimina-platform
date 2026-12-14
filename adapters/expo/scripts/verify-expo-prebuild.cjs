const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createDiminaPlugin } = require('../plugin');
const upstream = require('react-native-dimina/upstream.json');

async function installBridgeFixture(projectRoot) {
  const installedManifestPath = require.resolve('react-native-dimina/package.json');
  const installedManifest = JSON.parse(await fs.readFile(installedManifestPath, 'utf8'));
  const installedPackageDirectory = path.dirname(installedManifestPath);
  const fixtureDirectory = path.join(projectRoot, 'node_modules/react-native-dimina');
  await fs.mkdir(fixtureDirectory, { recursive: true });
  await fs.writeFile(path.join(fixtureDirectory, 'package.json'), JSON.stringify(installedManifest));
  // Only copy the published integration contract, never load the RN runtime.
  for (const resourcePath of ['upstream.json', 'ios/host']) {
    await fs.cp(path.join(installedPackageDirectory, resourcePath), path.join(fixtureDirectory, resourcePath), { recursive: true });
  }
}

async function verifyTemplate(templateDirectory, apiName) {
  const plugins = require(apiName);
  const projectRoot = await fs.mkdtemp(path.join(tmpdir(), 'dimina-expo-mods-'));
  try {
    for (const platform of ['ios', 'android']) {
      await fs.cp(path.join(templateDirectory, platform), path.join(projectRoot, platform), { recursive: true });
    }
    await fs.copyFile(path.join(templateDirectory, 'package.json'), path.join(projectRoot, 'package.json'));
    await installBridgeFixture(projectRoot);
    const sdkDirectory = path.join(projectRoot, 'vendor/dimina');
    await fs.mkdir(path.join(sdkDirectory, 'shared/jssdk'), { recursive: true });
    await fs.mkdir(path.join(sdkDirectory, 'iOS/dimina/Resources/JsSdk.bundle'), { recursive: true });
    await fs.writeFile(path.join(sdkDirectory, 'Package.swift'), '// swift-tools-version: 6.0\nlet package = Package(name: "Dimina")\n');
    await fs.writeFile(path.join(sdkDirectory, 'dimina-source.json'), JSON.stringify({ formatVersion: 1, commit: upstream.commit }));
    await fs.writeFile(path.join(sdkDirectory, 'shared/jssdk/config.json'), '{"versionCode":90}');
    await fs.writeFile(path.join(sdkDirectory, 'shared/jssdk/main.zip'), 'fixture for copying, not an executable SDK');
    const withDimina = createDiminaPlugin(plugins);
    async function compileMods() {
      const config = withDimina({
        name: 'HelloWorld', slug: 'dimina-expo-fixture', _internal: { projectRoot },
        ios: { bundleIdentifier: 'com.dimina.fixture' }, android: { package: 'com.dimina.fixture' },
      }, { ios: { sdkPath: 'vendor/dimina' } });
      await plugins.compileModsAsync(config, { projectRoot, platforms: ['ios', 'android'] });
    }
    await compileMods();
    const delegateFilename = (await fs.readdir(path.join(projectRoot, 'ios/HelloWorld')))
      .find(filename => /^AppDelegate\.(swift|mm|m)$/.test(filename));
    const generatedPaths = [
      'android/gradle.properties', 'android/build.gradle', 'android/settings.gradle', 'android/app/build.gradle',
      'ios/Podfile.properties.json', `ios/HelloWorld/${delegateFilename}`, 'ios/HelloWorld/DiminaHostAdapter.swift',
      'ios/HelloWorld.xcodeproj/project.pbxproj',
    ];
    const firstGeneration = await Promise.all(generatedPaths.map(filename => fs.readFile(path.join(projectRoot, filename), 'utf8')));
    await compileMods();
    const secondGeneration = await Promise.all(generatedPaths.map(filename => fs.readFile(path.join(projectRoot, filename), 'utf8')));
    assert.deepEqual(secondGeneration, firstGeneration, 'Repeating Expo mods must not duplicate native configuration');

    const project = plugins.IOSConfig.XcodeUtils.getPbxproj(projectRoot);
    const objects = project.hash.project.objects;
    const localPackages = Object.values(objects.XCLocalSwiftPackageReference).filter(value => value?.isa);
    assert.equal(localPackages.length, 1);
    assert.equal(localPackages[0].relativePath.replace(/^"|"$/g, ''), '../vendor/dimina');
    const products = Object.values(objects.XCSwiftPackageProductDependency).filter(value => value?.isa);
    assert.equal(products.filter(value => value.productName === 'Dimina').length, 1);
    const buildFiles = Object.values(objects.PBXBuildFile).filter(value => value?.isa);
    assert.equal(buildFiles.filter(value => value.productRef).length, 1);
    assert.equal(buildFiles.filter(value => value.fileRef_comment === 'DiminaHostAdapter.swift').length, 1);
    assert.ok(firstGeneration[5].includes('dimina-host-registration'));
    assert.ok(firstGeneration[6].includes('@objc(DiminaExpoHostAdapter)'));
    assert.ok(firstGeneration[0].includes('android.kotlinVersion=2.4.20'));
    assert.ok(firstGeneration[0].includes('reactNativeArchitectures=arm64-v8a'));
    assert.ok(firstGeneration[1].includes('dimina-android-versions'));
    const templateVersion = JSON.parse(await fs.readFile(path.join(templateDirectory, 'package.json'), 'utf8')).version;
    console.log(`Expo template ${templateVersion}, Config Plugins ${require(`${apiName}/package.json`).version}: dual-platform mods and second-run idempotence passed.`);
  } finally {
    await fs.rm(projectRoot, { recursive: true, force: true });
  }
}

(async () => {
  const templates = process.argv.slice(2);
  if (!templates.length) throw new Error('Pass one or more unpacked official expo-template-bare-minimum directories.');
  for (const templateDirectory of templates) {
    for (const apiName of ['expo-plugins-legacy', '@expo/config-plugins']) await verifyTemplate(path.resolve(templateDirectory), apiName);
  }
  console.log('Only Expo native generation mods were executed; no Pod install, SDK compilation, signing or device run was performed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
