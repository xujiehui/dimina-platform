const fs = require('node:fs/promises');
const path = require('node:path');
const { fail, compareVersions, writeGeneratedFile } = require('./utils');
const { prepareLocalSdk } = require('./ios-sdk');
const { registerHostInAppDelegate } = require('./app-delegate');
const { addLocalDiminaPackage } = require('./xcode');

async function getMinimumIosVersion(platformProjectRoot, upstream) {
  const podfile = await fs.readFile(path.join(platformProjectRoot, 'Podfile'), 'utf8');
  const defaultTarget = podfile.match(/platform\s+:ios,\s*podfile_properties\[['"]ios\.deploymentTarget['"]\]\s*\|\|\s*['"]([\d.]+)['"]/);
  if (!defaultTarget) fail('Cannot identify the Expo Podfile deployment target. Configure this custom Podfile explicitly.');
  let minimumVersion = upstream.ios.sdkMinimumOS;
  if (compareVersions(defaultTarget[1], minimumVersion) > 0) minimumVersion = defaultTarget[1];
  let properties;
  try { properties = JSON.parse(await fs.readFile(path.join(platformProjectRoot, 'Podfile.properties.json'), 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const configuredVersion = properties?.['ios.deploymentTarget'];
  if (configuredVersion !== undefined) {
    if (!/^\d+(?:\.\d+)*$/.test(configuredVersion)) fail('ios.deploymentTarget must be a numeric version.');
    if (compareVersions(configuredVersion, minimumVersion) > 0) minimumVersion = configuredVersion;
  }
  return minimumVersion;
}

function withDiminaIos(config, options, plugins, bridgePackage) {
  config = plugins.withXcodeProject(config, async modConfig => {
    const { projectRoot, platformProjectRoot, projectName } = modConfig.modRequest;
    const sdkDirectory = await prepareLocalSdk(projectRoot, options.sdkPath, bridgePackage.upstream);
    const nativeDirectory = await fs.realpath(platformProjectRoot);
    const relativeSdkPath = path.relative(nativeDirectory, sdkDirectory).split(path.sep).join('/');
    const minimumVersion = await getMinimumIosVersion(platformProjectRoot, bridgePackage.upstream);
    const adapterContents = await fs.readFile(bridgePackage.hostAdapterPath, 'utf8');
    const classAnnotation = '@objc public final class DiminaHostAdapter';
    if (!adapterContents.includes(classAnnotation)) fail('The installed RN adapter has changed; review its Expo registration before generating it.');
    await writeGeneratedFile(path.join(platformProjectRoot, projectName, 'DiminaHostAdapter.swift'),
      adapterContents.replace(classAnnotation, '@objc(DiminaExpoHostAdapter) public final class DiminaHostAdapter'));
    modConfig.modResults = addLocalDiminaPackage(
      modConfig.modResults, projectName, relativeSdkPath, minimumVersion, plugins.IOSConfig.XcodeUtils,
    );
    return modConfig;
  });
  config = plugins.withAppDelegate(config, modConfig => {
    modConfig.modResults.contents = registerHostInAppDelegate(modConfig.modResults.contents, modConfig.modResults.language);
    return modConfig;
  });
  config = plugins.withPodfileProperties(config, async modConfig => {
    const minimumVersion = await getMinimumIosVersion(modConfig.modRequest.platformProjectRoot, bridgePackage.upstream);
    const configuredVersion = modConfig.modResults['ios.deploymentTarget'];
    if (!configuredVersion || compareVersions(configuredVersion, minimumVersion) < 0) {
      modConfig.modResults['ios.deploymentTarget'] = minimumVersion;
    }
    return modConfig;
  });
  return config;
}

module.exports = { withDiminaIos };
