const getExpoConfigPlugins = require('./expo-api');
const { normalizeOptions } = require('./options');
const { resolveBridgePackage } = require('./bridge-package');
const { withDiminaAndroid } = require('./android');
const { withDiminaIos } = require('./ios');
const packageManifest = require('../package.json');

function createDiminaPlugin(plugins = getExpoConfigPlugins()) {
  return plugins.createRunOncePlugin((config, options) => {
    const bridgePackage = resolveBridgePackage(config._internal?.projectRoot);
    const normalizedOptions = normalizeOptions(options, bridgePackage.upstream);
    if (normalizedOptions.android) config = withDiminaAndroid(config, normalizedOptions.android, plugins);
    if (normalizedOptions.ios) config = withDiminaIos(config, normalizedOptions.ios, plugins, bridgePackage);
    return config;
  }, packageManifest.name, packageManifest.version);
}

module.exports = { createDiminaPlugin };
