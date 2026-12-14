// Prebuild entry only. The separately installed RN package owns the JS runtime API.
const { createDiminaPlugin } = require('./plugin');
const getExpoConfigPlugins = require('./plugin/expo-api');

module.exports = function withDimina(config, options) {
  const plugins = getExpoConfigPlugins(config._internal?.projectRoot);
  return createDiminaPlugin(plugins)(config, options);
};
