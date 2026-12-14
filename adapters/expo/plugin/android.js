const fs = require('node:fs/promises');
const path = require('node:path');
const { fail, compareVersions, removeGeneratedBlock, generatedBlock } = require('./utils');

function inspectGroovy(contents, language = 'groovy') {
  if (language !== 'groovy') fail('Only Groovy Android Gradle templates are supported; Kotlin DSL is not supported.');
  // Mask literals/comments without changing offsets, then track only brace scopes.
  const code = contents.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'''(?:\\[\s\S]|(?!''')[\s\S])*'''|"""(?:\\[\s\S]|(?!""")[\s\S])*"""|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g,
    literal => literal.replace(/[^\r\n]/g, ' '));
  if (/['"/]/.test(code)) fail('Unsupported Gradle string/comment syntax (including slashy strings); use standard Groovy templates.');
  const scopes = [];
  const stack = [];
  for (const brace of code.matchAll(/[{}]/g)) {
    if (brace[0] === '{') {
      const header = code.slice(0, brace.index).match(/(?:^|[{};\r\n])\s*([A-Za-z_]\w*)\s*$/);
      const scope = { name: header && header[1], parent: stack[stack.length - 1], open: brace.index };
      scopes.push(scope);
      stack.push(scope);
    } else {
      if (!stack.length) fail('Unbalanced Android Gradle braces; refusing to inject configuration.');
      stack.pop().close = brace.index;
    }
  }
  if (stack.length) fail('Unbalanced Android Gradle braces; refusing to inject configuration.');
  return { code, scopes };
}

function findSettingsRepository(contents, language = 'groovy') {
  const { code, scopes } = inspectGroovy(contents, language);
  const declarations = code.match(/\bdependencyResolutionManagement\b/g) || [];
  if (!declarations.length) return null;
  const centralScopes = scopes.filter(scope => scope.name === 'dependencyResolutionManagement' && !scope.parent);
  if (declarations.length !== 1 || centralScopes.length !== 1) {
    fail('Expected one top-level dependencyResolutionManagement { ... } block in settings.gradle.');
  }
  const centralScope = centralScopes[0];
  const repositories = scopes.filter(scope => scope.name === 'repositories' && scope.parent === centralScope);
  const references = code.slice(centralScope.open + 1, centralScope.close).match(/\brepositories\b/g) || [];
  if (repositories.length !== 1 || references.length !== 1) {
    fail('Expected one direct repositories { ... } block inside dependencyResolutionManagement; custom settings are unsupported.');
  }
  return repositories[0];
}

function appendGeneratedBlock(contents, name, body) {
  return `${removeGeneratedBlock(contents, name).trimEnd()}\n\n${generatedBlock(name, body)}`;
}

function transformGradleProperties(properties, options) {
  let kotlinVersion = options.kotlinVersion;
  for (const property of properties) {
    if (property.type !== 'property' || property.key !== 'android.kotlinVersion') continue;
    if (typeof property.value !== 'string' || !/^\d+\.\d+\.\d+$/.test(property.value)) {
      fail('Existing android.kotlinVersion must be a stable x.y.z version; refusing to replace a custom or prerelease value.');
    }
    if (compareVersions(property.value, kotlinVersion) > 0) kotlinVersion = property.value;
  }
  const replacements = new Map([
    ['DiminaReactNative_sdkCoordinate', options.sdkCoordinate],
    ['android.kotlinVersion', kotlinVersion],
  ]);
  if (options.arm64Only === true) replacements.set('reactNativeArchitectures', 'arm64-v8a');
  return properties.filter(property => property.type !== 'property' || !replacements.has(property.key))
    .concat([...replacements].map(([key, value]) => ({ type: 'property', key, value })));
}

function transformSettingsGradle(contents, options, language = 'groovy') {
  const cleaned = removeGeneratedBlock(contents, 'android-repositories');
  const repository = findSettingsRepository(cleaned, language);
  if (!repository) return cleaned;
  const lineStart = cleaned.lastIndexOf('\n', repository.close) + 1;
  const closingPrefix = cleaned.slice(lineStart, repository.close);
  const indentation = closingPrefix.match(/^[ \t]*/)[0];
  const inlineClosing = closingPrefix.trim().length > 0;
  const insertionIndex = inlineClosing ? repository.close : lineStart;
  const block = generatedBlock('android-repositories', `maven { url ${JSON.stringify(options.mavenRepository)} }`, `${indentation}    `);
  return cleaned.slice(0, insertionIndex) + (inlineClosing ? '\n' : '') + block
    + (inlineClosing ? indentation : '') + cleaned.slice(insertionIndex);
}

function configureKotlinClasspath(contents) {
  let cleaned = removeGeneratedBlock(contents, 'android-kotlin-classpath');
  cleaned = cleaned.replace(/^[ \t]*classpath\(['"]org\.jetbrains\.kotlin:kotlin-gradle-plugin['"]\)[ \t]*\r?\n/gm, '');
  const { scopes } = inspectGroovy(cleaned);
  const buildscript = scopes.find(scope => scope.name === 'buildscript' && !scope.parent);
  const dependencies = scopes.filter(scope => scope.name === 'dependencies' && scope.parent === buildscript);
  if (dependencies.length !== 1) fail('Expected one buildscript dependencies block to configure Kotlin.');
  const existingBody = cleaned.slice(dependencies[0].open, dependencies[0].close);
  if (existingBody.includes('org.jetbrains.kotlin:kotlin-gradle-plugin')) {
    if (!/def\s+kotlinVersion\s*=\s*findProperty\(['"]android\.kotlinVersion['"]\)/.test(existingBody)
        || !existingBody.includes('kotlin-gradle-plugin:$kotlinVersion')) {
      fail('A custom Kotlin classpath cannot be safely rewritten. Make it explicitly consume android.kotlinVersion before prebuild.');
    }
    return cleaned;
  }
  const insertionIndex = dependencies[0].open + 1;
  const block = generatedBlock('android-kotlin-classpath',
    'classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:${findProperty(\'android.kotlinVersion\')}")', '    ');
  return cleaned.slice(0, insertionIndex) + '\n' + block + cleaned.slice(insertionIndex).replace(/^\r?\n/, '');
}

function transformProjectBuildGradle(contents, settingsContents, options, language = 'groovy') {
  let transformed = removeGeneratedBlock(removeGeneratedBlock(contents, 'android-repositories'), 'android-versions');
  const { code, scopes } = inspectGroovy(transformed, language);
  const buildscripts = scopes.filter(scope => scope.name === 'buildscript' && !scope.parent);
  const hasVersionExtension = scopes.some(scope => scope.name === 'ext'
    && (!scope.parent || scope.parent === buildscripts[0])
    && /\bminSdkVersion\s*=/.test(code.slice(scope.open, scope.close))
    && /\bcompileSdkVersion\s*=/.test(code.slice(scope.open, scope.close)));
  const hasExpoRootPlugin = [...transformed.matchAll(/\bapply\s+plugin\s*:\s*(['"])expo-root-project\1/g)]
    .some(match => code.slice(match.index, match.index + 5) === 'apply');
  if (buildscripts.length !== 1 || (!hasVersionExtension && !hasExpoRootPlugin)) {
    fail('Unsupported root build.gradle: expected buildscript and SDK ext values or the expo-root-project plugin.');
  }
  transformed = configureKotlinClasspath(transformed);
  // Read the settings structure independently of mod execution order.
  if (!findSettingsRepository(removeGeneratedBlock(settingsContents, 'android-repositories'))) {
    transformed = appendGeneratedBlock(transformed, 'android-repositories',
      `allprojects {\n    repositories {\n        maven { url ${JSON.stringify(options.mavenRepository)} }\n    }\n}`);
  }
  const versions = [['minSdkVersion', 26], ['compileSdkVersion', 35]].map(([property, minimum]) =>
    `    ${property} = Math.max(${minimum}, (rootProject.ext.has('${property}') ? rootProject.ext.${property} : ${minimum}).toString().toInteger())`);
  return appendGeneratedBlock(transformed, 'android-versions', `ext {\n${versions.join('\n')}\n}`);
}

function transformAppBuildGradle(contents, language = 'groovy') {
  const cleaned = removeGeneratedBlock(contents, 'android-resources');
  const { scopes } = inspectGroovy(cleaned, language);
  if (scopes.filter(scope => scope.name === 'android' && !scope.parent).length !== 1) {
    fail('Unsupported app/build.gradle: expected one top-level android { ... } block.');
  }
  return appendGeneratedBlock(cleaned, 'android-resources',
    "android {\n    androidResources {\n        noCompress += ['json', 'zip']\n    }\n}");
}

function withDiminaAndroid(config, options, plugins) {
  config = plugins.withGradleProperties(config, mod => {
    mod.modResults = transformGradleProperties(mod.modResults, options);
    return mod;
  });
  config = plugins.withSettingsGradle(config, mod => {
    mod.modResults.contents = transformSettingsGradle(mod.modResults.contents, options, mod.modResults.language);
    return mod;
  });
  config = plugins.withProjectBuildGradle(config, async mod => {
    let settingsContents;
    try {
      settingsContents = await fs.readFile(path.join(mod.modRequest.platformProjectRoot, 'settings.gradle'), 'utf8');
    } catch (error) {
      fail(`Cannot read Android settings.gradle; only Groovy settings (not settings.gradle.kts) are supported: ${error.message}`);
    }
    mod.modResults.contents = transformProjectBuildGradle(
      mod.modResults.contents, settingsContents, options, mod.modResults.language);
    return mod;
  });
  return plugins.withAppBuildGradle(config, mod => {
    mod.modResults.contents = transformAppBuildGradle(mod.modResults.contents, mod.modResults.language);
    return mod;
  });
}

module.exports = {
  withDiminaAndroid,
  transformGradleProperties,
  transformSettingsGradle,
  transformProjectBuildGradle,
  transformAppBuildGradle,
};
