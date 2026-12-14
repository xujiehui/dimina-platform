const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
// SDK 51 predates the default exports support used by the shared protocol and SHA-256 package.
config.resolver.unstable_enablePackageExports = true;
config.resolver.unstable_enableSymlinks = true;

module.exports = config;
