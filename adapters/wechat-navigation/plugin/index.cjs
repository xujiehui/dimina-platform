const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const upstream = require('../upstream.json');
const metadata = require('../package.json');
const { prepareSdk } = require('../scripts/prepare-sdk.cjs');

function fail(message) { throw new Error(`[Dimina WeChat Navigation] ${message}`); }
function requireObject(value, allowedKeys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowedKeys.includes(key))) {
    fail(`Invalid ${name} options.`);
  }
}
function normalizeOptions(options = {}) {
  requireObject(options, ['android', 'ios'], 'plugin');
  const normalized = {};
  for (const platform of ['android', 'ios']) {
    if (options[platform] === false) { normalized[platform] = false; continue; }
    const platformOptions = options[platform];
    requireObject(platformOptions, platform === 'android' ? ['sdkPath', 'kotlinVersion', 'arm64Only'] : ['sdkPath'], platform);
    const sdkPath = platformOptions.sdkPath;
    const pathSegments = typeof sdkPath === 'string' ? sdkPath.split('/').filter(segment => segment && segment !== '.').map(segment => segment.toLowerCase()) : [];
    if (typeof sdkPath !== 'string' || !sdkPath.trim() || path.isAbsolute(sdkPath) || path.win32.isAbsolute(sdkPath) ||
        /[\\$\x00-\x1f\x7f]/.test(sdkPath) || pathSegments.some(segment => segment === '..' || segment === 'node_modules') ||
        ['android', 'ios'].includes(pathSegments[0]) || !pathSegments.length) fail(`${platform}.sdkPath must name a project-local SDK outside generated native directories.`);
    if (platformOptions.kotlinVersion !== undefined && (typeof platformOptions.kotlinVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(platformOptions.kotlinVersion))) fail('Use a stable Kotlin version.');
    if (platformOptions.arm64Only !== undefined && typeof platformOptions.arm64Only !== 'boolean') fail('arm64Only must be a boolean.');
    normalized[platform] = { ...platformOptions };
  }
  return normalized;
}

function resolveBase(projectRoot) {
  const hostRequire = createRequire(path.resolve(projectRoot, 'package.json'));
  const packages = {};
  for (const packageName of ['react-native-dimina', 'expo-dimina-plugin']) {
    let manifestPath;
    try { manifestPath = hostRequire.resolve(`${packageName}/package.json`); }
    catch { fail(`Install ${packageName} alongside this package. No source-checkout fallback is used.`); }
    const packageMetadata = hostRequire(manifestPath);
    if (!/^0\.1\.\d+$/.test(packageMetadata.version)) fail(`Unsupported ${packageName} version ${packageMetadata.version}; review integration before upgrading.`);
    packages[packageName] = path.dirname(manifestPath);
  }
  const expoDirectory = packages['expo-dimina-plugin'];
  const bridge = require(path.join(expoDirectory, 'plugin/bridge-package.js')).resolveBridgePackage(projectRoot);
  if (bridge.upstream.commit !== upstream.commit) fail('The installed RN package targets a different SDK commit.');
  let plugins;
  try { plugins = hostRequire('expo/config-plugins'); }
  catch { try { plugins = hostRequire('@expo/config-plugins'); } catch { fail('Install Expo Config Plugins in the host project.'); } }
  return { bridge, plugins, expoDirectory };
}

async function preparePlatform(projectRoot, platform, options) {
  const projectDirectory = await fs.realpath(projectRoot);
  if (/[\x00-\x1f\x7f$]/.test(projectDirectory)) fail('Project paths cannot contain control characters or Gradle interpolation.');
  const sourcePath = path.resolve(projectDirectory, options.sdkPath);
  let candidate = projectDirectory;
  for (const segment of path.relative(projectDirectory, sourcePath).split(path.sep)) {
    candidate = path.join(candidate, segment);
    const status = await fs.lstat(candidate);
    if (!status.isDirectory() || status.isSymbolicLink()) fail('SDK paths must not contain symlinks.');
  }
  return prepareSdk({ platform, sourcePath, destinationRoot: path.join(projectDirectory, '.dimina/wechat-navigation', platform) });
}

function usesVersionCatalogOnly(settings) {
  const code = settings.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g,
    literal => literal.replace(/[^\r\n]/g, ' '));
  const declaration = /\bdependencyResolutionManagement\s*\{/.exec(code);
  if (!declaration) return false;
  let depth = 1;
  let end = declaration.index + declaration[0].length;
  const bodyStart = end;
  for (; end < code.length && depth > 0; end++) {
    if (code[end] === '{') depth++;
    else if (code[end] === '}') depth--;
  }
  const body = code.slice(bodyStart, end - 1);
  return depth === 0 && /^\s*versionCatalogs\s*\{/.test(body) && !/\brepositories(?:Mode)?\b/.test(body);
}

function withAndroid(config, options, base) {
  const { plugins, bridge, expoDirectory } = base;
  // Reuse the installed base plugin's transformations; no native bridge or SDK is duplicated.
  const transforms = require(path.join(expoDirectory, 'plugin/android.js'));
  const { removeGeneratedBlock, generatedBlock, compareVersions } = require(path.join(expoDirectory, 'plugin/utils.js'));
  let preparation;
  const prepare = request => preparation || (preparation = preparePlatform(request.projectRoot, 'android', options));
  const resolveOptions = async request => {
    const result = await prepare(request);
    const kotlinVersion = options.kotlinVersion || result.kotlinVersion;
    if (compareVersions(kotlinVersion, result.kotlinVersion) < 0) fail(`Kotlin must be >= ${result.kotlinVersion} for the selected source.`);
    return { sdkCoordinate: bridge.upstream.android.mavenCoordinate, mavenRepository: 'https://jitpack.io', kotlinVersion,
      arm64Only: options.arm64Only !== false, result };
  };
  config = plugins.withGradleProperties(config, async mod => {
    const resolved = await resolveOptions(mod.modRequest);
    const manifestPath = path.relative(mod.modRequest.platformProjectRoot, resolved.result.manifestPath).split(path.sep).join('/');
    const cleaned = mod.modResults.filter(entry => entry.type !== 'property' ||
      !['DiminaReactNative_navigationManifest', 'DiminaReactNative_sdkSourceManifest', 'DiminaWechatNavigation_manifest'].includes(entry.key));
    mod.modResults = transforms.transformGradleProperties(cleaned, resolved);
    mod.modResults.push({ type: 'property', key: 'DiminaWechatNavigation_manifest', value: manifestPath });
    if (resolved.result.compileSdk === 34) {
      mod.modResults.push({ type: 'property', key: 'DiminaReactNative_sdkSourceManifest', value: manifestPath });
    }
    return mod;
  });
  config = plugins.withSettingsGradle(config, async mod => {
    const resolved = await resolveOptions(mod.modRequest);
    let contents = removeGeneratedBlock(removeGeneratedBlock(mod.modResults.contents, 'wechat-navigation'), 'android-navigation');
    contents = usesVersionCatalogOnly(contents) ? contents : transforms.transformSettingsGradle(contents, resolved, mod.modResults.language);
    const sdkPath = path.relative(mod.modRequest.platformProjectRoot, resolved.result.androidRoot).split(path.sep).join('/');
    if (/[\x00-\x1f\x7f$]/.test(sdkPath)) fail('Unsafe prepared SDK path.');
    const coordinate = bridge.upstream.android.mavenCoordinate.split(':').slice(0, 2).join(':');
    mod.modResults.contents = `${contents.trimEnd()}\n\n${generatedBlock('wechat-navigation',
      `includeBuild(${JSON.stringify(sdkPath)}) {\n    dependencySubstitution {\n        substitute module(${JSON.stringify(coordinate)}) using project(':dimina')\n    }\n}`)}`;
    return mod;
  });
  config = plugins.withProjectBuildGradle(config, async mod => {
    const resolved = await resolveOptions(mod.modRequest);
    const settings = await fs.readFile(path.join(mod.modRequest.platformProjectRoot, 'settings.gradle'), 'utf8');
    const contents = removeGeneratedBlock(mod.modResults.contents, 'wechat-verification');
    let transformed = transforms.transformProjectBuildGradle(contents, usesVersionCatalogOnly(settings) ? '' : settings,
      resolved, mod.modResults.language);
    // Only lower the base plugin's generated minimum for an explicitly verified API 34 source rebuild.
    if (resolved.result.compileSdk === 34) transformed = transformed.replace('compileSdkVersion = Math.max(35,', 'compileSdkVersion = Math.max(34,');
    const verifier = path.relative(mod.modRequest.platformProjectRoot, path.join(__dirname, '../android/verify-navigation-sdk.gradle')).split(path.sep).join('/');
    if (/[\x00-\x1f\x7f$]/.test(verifier)) fail('Unsafe navigation verifier path.');
    mod.modResults.contents = `${transformed.trimEnd()}\n\n${generatedBlock('wechat-verification', `apply from: ${JSON.stringify(verifier)}`)}`;
    return mod;
  });
  return plugins.withAppBuildGradle(config, mod => {
    mod.modResults.contents = transforms.transformAppBuildGradle(mod.modResults.contents, mod.modResults.language);
    return mod;
  });
}

function withIos(config, options, base) {
  const { plugins, bridge, expoDirectory } = base;
  const sdkOptions = { sdkPath: options.sdkPath };
  config = require(path.join(expoDirectory, 'plugin/ios.js')).withDiminaIos(config, sdkOptions, plugins, bridge);
  let preparation;
  // Registered last, so this runs before the unchanged base Xcode mod and supplies its SDK input.
  return plugins.withXcodeProject(config, async mod => {
    preparation ||= preparePlatform(mod.modRequest.projectRoot, 'ios', options);
    const result = await preparation;
    sdkOptions.sdkPath = path.relative(mod.modRequest.projectRoot, result.sourceRoot).split(path.sep).join('/');
    return mod;
  });
}

function withWechatNavigation(config, options) {
  const normalized = normalizeOptions(options);
  if (!normalized.android && !normalized.ios) return config;
  if (config._internal?.pluginHistory?.[metadata.name]) return config;
  const projectRoot = config._internal?.projectRoot;
  if (!projectRoot) fail('Expo projectRoot is required.');
  const base = resolveBase(projectRoot);
  const declaresBasePlugin = (config.plugins || []).some(entry => (Array.isArray(entry) ? entry[0] : entry) === 'expo-dimina-plugin');
  if (declaresBasePlugin || config._internal?.pluginHistory?.['expo-dimina-plugin']) {
    fail('Use this enhancement instead of a separate expo-dimina-plugin entry; both packages remain installed. Registering both could link two SDKs.');
  }
  return base.plugins.createRunOncePlugin((configuration) => {
    configuration._internal ||= {};
    configuration._internal.pluginHistory ||= {};
    configuration._internal.pluginHistory['expo-dimina-plugin'] = { name: 'expo-dimina-plugin', version: 'delegated-by-dimina-wechat-navigation' };
    if (normalized.android) configuration = withAndroid(configuration, normalized.android, base);
    if (normalized.ios) configuration = withIos(configuration, normalized.ios, base);
    return configuration;
  }, metadata.name, metadata.version)(config);
}

module.exports = { withWechatNavigation, normalizeOptions, preparePlatform };
