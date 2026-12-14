const { resolveBridgePackage } = require('./bridge-package');
const { fail, compareVersions } = require('./utils');

function requireObject(value, name, allowedKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) fail(`Unknown ${name} option: ${key}`);
  }
}

function normalizeOptions(options = {}, upstream = resolveBridgePackage().upstream) {
  requireObject(options, 'plugin', ['android', 'ios']);
  const normalized = { android: false, ios: false };
  if (options.android !== false) {
    const android = options.android || {};
    requireObject(android, 'android', ['sdkCoordinate', 'mavenRepository', 'kotlinVersion', 'arm64Only']);
    const sdkCoordinate = android.sdkCoordinate || upstream.android.mavenCoordinate;
    if (typeof sdkCoordinate !== 'string'
        || !/^[\w.-]+:[\w.-]+:[\w.-]+$/.test(sdkCoordinate)
        || /latest|snapshot/i.test(sdkCoordinate)) {
      fail('android.sdkCoordinate must be a fixed group:artifact:version, not a dynamic version.');
    }
    const mavenRepository = android.mavenRepository || 'https://jitpack.io';
    let repositoryUrl;
    try { repositoryUrl = new URL(mavenRepository); } catch { fail('android.mavenRepository must be an HTTPS URL.'); }
    if (repositoryUrl.protocol !== 'https:' || repositoryUrl.username || repositoryUrl.password
        || /[\s$'"\\]/.test(mavenRepository)) {
      fail('android.mavenRepository must be an HTTPS URL without credentials or Gradle interpolation.');
    }
    const kotlinVersion = android.kotlinVersion || upstream.android.minimumKotlinCompilerVersion;
    if (typeof kotlinVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(kotlinVersion)
        || compareVersions(kotlinVersion, upstream.android.minimumKotlinCompilerVersion) < 0) {
      fail(`android.kotlinVersion must be a stable version >= ${upstream.android.minimumKotlinCompilerVersion}.`);
    }
    if (android.arm64Only !== undefined && typeof android.arm64Only !== 'boolean') fail('android.arm64Only must be a boolean.');
    normalized.android = { sdkCoordinate, mavenRepository, kotlinVersion, arm64Only: android.arm64Only !== false };
  }
  if (options.ios !== false) {
    const ios = options.ios || {};
    requireObject(ios, 'ios', ['sdkPath']);
    if (ios.sdkPath !== undefined && (typeof ios.sdkPath !== 'string' || !ios.sdkPath.trim())) {
      fail('ios.sdkPath must be a project-relative SDK source directory.');
    }
    normalized.ios = { sdkPath: ios.sdkPath };
  }
  return normalized;
}

module.exports = { normalizeOptions };
