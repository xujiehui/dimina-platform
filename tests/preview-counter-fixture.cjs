const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

// Call only on a disposable copy of the official base; retain its existing pages and configuration.
async function addPreviewCounterPage(projectDirectory) {
  const counterPagePath = "pages/gui-smoke-counter/index";
  const pageDirectory = join(projectDirectory, "pages/gui-smoke-counter");
  const markupPath = join(pageDirectory, "index.wxml");
  const scriptPath = join(pageDirectory, "index.js");
  const appConfigurationPath = join(projectDirectory, "app.json");
  const appConfiguration = JSON.parse(await readFile(appConfigurationPath, "utf8"));

  await mkdir(pageDirectory);
  await Promise.all([
    writeFile(markupPath, `<view class="page">
  <text class="title">{{title}}</text>
  <text class="count">{{count}}</text>
  <button class="primary" bindtap="increment">Add one</button>
  <button bindtap="reset">Reset</button>
</view>
`, { flag: "wx" }),
    writeFile(scriptPath, `Page({
  data: { title: "Hello, Dimina", count: 0 },
  increment() {
    this.setData({ count: this.data.count + 1 });
  },
  reset() {
    this.setData({ count: 0 });
  },
});
`, { flag: "wx" }),
    writeFile(join(pageDirectory, "index.wxss"), `.page {
  padding: 24px;
}
.title {
  display: block;
  font-size: 24px;
  font-weight: 600;
}
.count {
  display: block;
  margin: 24px 0;
  font-size: 48px;
}
.primary {
  color: #ffffff;
  background: #176b52;
}
`, { flag: "wx" }),
    writeFile(join(pageDirectory, "index.json"), "{}\n", { flag: "wx" }),
  ]);
  appConfiguration.pages = [counterPagePath, ...appConfiguration.pages];
  await writeFile(appConfigurationPath, `${JSON.stringify(appConfiguration, null, 2)}\n`);
  return { pageDirectory, markupPath, scriptPath };
}

module.exports = { addPreviewCounterPage };
