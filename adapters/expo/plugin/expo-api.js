const { createRequire } = require('node:module');
const path = require('node:path');

module.exports = function getExpoConfigPlugins(projectRoot) {
  const hostRequire = projectRoot ? createRequire(path.join(projectRoot, 'package.json')) : require;
  try {
    return hostRequire('expo/config-plugins');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes("'expo/config-plugins'")) {
      throw error;
    }
    // Standalone plugin tests and older Expo installations may expose this directly.
    return require('@expo/config-plugins');
  }
};
