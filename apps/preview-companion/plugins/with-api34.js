const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');

function appendManagedBlock(contents, name, body) {
  const start = `// @generated begin dimina-api34-${name}`;
  const end = `// @generated end dimina-api34-${name}`;
  const escapedStart = start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = `${start}\n${body}\n${end}\n`;
  if (contents.includes(start)) {
    return contents.replace(new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}\\s*`, 'g'), () => block);
  }
  return `${contents.trimEnd()}\n\n${block}`;
}

module.exports = function withApi34(config) {
  // Shared by independent hosts; do not require the companion's node_modules.
  const projectRoot = config._internal?.projectRoot || path.resolve(__dirname, '..');
  const hostRequire = createRequire(path.join(projectRoot, 'package.json'));
  const { withAppBuildGradle, withDangerousMod, withGradleProperties, withProjectBuildGradle, withSettingsGradle } = hostRequire('expo/config-plugins');
  config = withGradleProperties(config, (mod) => {
    const values = new Map([
      ['android.minSdkVersion', '26'], ['android.compileSdkVersion', '34'],
      ['android.targetSdkVersion', '34'], ['android.buildToolsVersion', '34.0.0'],
      ['android.kotlinVersion', '2.0.21'], ['reactNativeArchitectures', 'arm64-v8a'],
      ['newArchEnabled', 'false'], ['android.useAndroidX', 'true'],
      ['org.gradle.jvmargs', '-Xmx3072m -XX:MaxMetaspaceSize=768m -Dfile.encoding=UTF-8'],
      ['org.gradle.workers.max', '2'],
    ]);
    mod.modResults = mod.modResults.filter((entry) => entry.type !== 'property' ||
      (!values.has(entry.key) && entry.key !== 'DiminaReactNative_sdkSourceManifest'));
    mod.modResults.push(...[...values].map(([key, value]) => ({ type: 'property', key, value })));
    return mod;
  });
  config = withSettingsGradle(config, (mod) => {
    if (mod.modResults.language !== 'groovy') throw new Error('API 34 preview requires a standard Groovy Expo template.');
    // SDK selection now belongs to expo-dimina-plugin; remove only the old managed hookup.
    mod.modResults.contents = mod.modResults.contents.replace(
      /\/\/ @generated begin dimina-api34-sdk[\s\S]*?\/\/ @generated end dimina-api34-sdk\s*/g, '');
    return mod;
  });
  config = withProjectBuildGradle(config, (mod) => {
    if (mod.modResults.language !== 'groovy') throw new Error('API 34 preview requires a standard Groovy Expo template.');
    let contents = mod.modResults.contents;
    contents = contents.replace(/classpath\(['"]com\.android\.tools\.build:gradle(?::[^'"]+)?['"]\)/g,
      'classpath("com.android.tools.build:gradle:8.7.3")');
    contents = contents.replace(/classpath\(['"]org\.jetbrains\.kotlin:kotlin-gradle-plugin(?::[^'"]+)?['"]\)/g,
      "classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')");
    contents = contents.replace(/\/\/ @generated begin dimina-api34-repositories[\s\S]*?\/\/ @generated end dimina-api34-repositories\s*/g, '');
    mod.modResults.contents = appendManagedBlock(contents, 'guard', `gradle.projectsEvaluated {
    allprojects { candidate ->
        def androidExtension = candidate.extensions.findByName('android')
        if (androidExtension != null && androidExtension.compileSdk != 34) {
            throw new GradleException("API 34 build refused: " + candidate.path + " resolved compileSdk=" + androidExtension.compileSdk)
        }
    }
}`);
    return mod;
  });
  config = withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = appendManagedBlock(mod.modResults.contents, 'resources', `// RN 0.74's legacy bridge does not apply reactNativeArchitectures to APK packaging.
android.defaultConfig.ndk {
    abiFilters.clear()
    abiFilters.add('arm64-v8a')
}`);
    return mod;
  });
  return withDangerousMod(config, ['android', async (mod) => {
    const wrapperPath = path.join(mod.modRequest.platformProjectRoot, 'gradle/wrapper/gradle-wrapper.properties');
    const contents = await fs.readFile(wrapperPath, 'utf8');
    if (!/^distributionUrl=.*gradle-[\d.]+-(?:all|bin)\.zip$/m.test(contents)) {
      throw new Error('Unknown Gradle wrapper; refusing to replace a custom distribution.');
    }
    // RN 0.74's plugin still uses serviceOf, which was removed in newer Gradle releases.
    const wrapper = contents.replace(/^distributionUrl=.*$/m,
      'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10.2-bin.zip');
    const checksum = '31c55713e40233a8303827ceb42ca48a47267a0ad4bab9177123121e71524c26';
    await fs.writeFile(wrapperPath, wrapper.replace(/^distributionSha256Sum=.*\r?\n?/m, '').trimEnd() +
      `\ndistributionSha256Sum=${checksum}\n`);
    return mod;
  }]);
};
