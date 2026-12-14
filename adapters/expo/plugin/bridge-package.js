const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const semver = require('semver');
const packageManifest = require('../package.json');
const { fail } = require('./utils');

const bridgePackageName = 'react-native-dimina';

function resolveBridgePackage(projectRoot) {
  const hostRequire = projectRoot ? createRequire(path.resolve(projectRoot, 'package.json')) : require;
  let manifestPath;
  try {
    manifestPath = hostRequire.resolve(`${bridgePackageName}/package.json`);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    fail(`Install ${bridgePackageName} in the Expo project alongside ${packageManifest.name}. The Expo plugin does not bundle a native bridge.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const supportedVersion = packageManifest.peerDependencies[bridgePackageName];
  if (!semver.satisfies(manifest.version, supportedVersion)) {
    fail(`${packageManifest.name} ${packageManifest.version} requires ${bridgePackageName} ${supportedVersion}; found ${manifest.version}.`);
  }
  const packageDirectory = path.dirname(manifestPath);
  const upstreamPath = path.join(packageDirectory, 'upstream.json');
  const hostAdapterPath = path.join(packageDirectory, 'ios/host/DiminaHostAdapter.swift');
  if (!fs.existsSync(upstreamPath) || !fs.existsSync(hostAdapterPath)) {
    fail(`The installed ${bridgePackageName} is missing published integration resources. Reinstall its complete package.`);
  }
  const upstream = JSON.parse(fs.readFileSync(upstreamPath, 'utf8'));
  return { packageDirectory, version: manifest.version, upstream, hostAdapterPath };
}

module.exports = { resolveBridgePackage };
