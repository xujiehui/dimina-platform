const { devDependencies } = require("../../package.json");

module.exports = {
  packagerConfig: {
    name: "Dimina Studio PoC",
    executableName: "dimina-studio",
    appBundleId: "local.diminasuperapp.studio.poc",
    electronVersion: devDependencies.electron,
    asar: true,
    extraResource: ["resources/toolchain"],
    ignore: [/^\/node_modules/, /^\/src/, /^\/resources\/toolchain/, /^\/out/],
  },
  rebuildConfig: {},
  makers: [{ name: "@electron-forge/maker-zip", platforms: ["darwin", "win32", "linux"] }],
};
