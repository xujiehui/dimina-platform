const { fail, removeGeneratedBlock, generatedBlock } = require('./utils');

function registerHostInAppDelegate(contents, language) {
  let result = removeGeneratedBlock(removeGeneratedBlock(contents, 'host-registration'), 'host-import');
  if (/RNDiminaHostRegistry(?:\s*\.|\s+registerHost)/.test(result)) {
    fail('AppDelegate already registers a Dimina host outside the plugin. Remove the manual registration before using this plugin.');
  }
  let signature;
  let registration;
  if (language === 'swift') {
    signature = /didFinishLaunchingWithOptions[^{}]*?\)\s*->\s*Bool\s*\{/g;
    registration = 'RNDiminaHostRegistry.registerHost(DiminaHostAdapter())';
    if (!/^\s*(?:(?:internal|public)\s+)?import DiminaReactNative\s*$/m.test(result)) {
      result = generatedBlock('host-import', 'import DiminaReactNative') + result;
    }
  } else if (language === 'objc' || language === 'objcpp') {
    signature = /didFinishLaunchingWithOptions\s*:[^{};]*?\{/g;
    registration = [
      'id<RNDiminaHost> diminaHost = (id<RNDiminaHost>)[NSClassFromString(@"DiminaExpoHostAdapter") new];',
      'if (diminaHost == nil) {',
      '  [NSException raise:NSInternalInconsistencyException format:@"DiminaHostAdapter.swift is missing from the app target"];',
      '}',
      '[RNDiminaHostRegistry registerHost:diminaHost];',
    ].join('\n');
    if (!result.includes('#import <DiminaReactNative/RNDiminaHost.h>')) {
      result = generatedBlock('host-import', '#import <DiminaReactNative/RNDiminaHost.h>') + result;
    }
  } else {
    fail(`Unsupported AppDelegate language: ${language}`);
  }
  const matches = [...result.matchAll(signature)];
  if (matches.length !== 1) {
    fail('Cannot identify a single AppDelegate didFinishLaunchingWithOptions body. No startup code was guessed or replaced.');
  }
  const insertionIndex = matches[0].index + matches[0][0].length;
  // Keep registration before Expo creates or starts the React Native runtime.
  const remainder = result.slice(insertionIndex).replace(/^\r?\n/, '');
  return result.slice(0, insertionIndex) + '\n'
    + generatedBlock('host-registration', registration, '  ') + remainder;
}

module.exports = { registerHostInAppDelegate };
