# 第三方组件与分发说明

本仓库新增代码采用 [MIT 许可证](LICENSE)，允许在保留版权声明和许可声明的前提下使用、复制、修改、分发及商业使用，完整条款以 `LICENSE` 为准。官方示例模板、第三方组件及其衍生资源仍遵循各自的上游许可证；本仓库的 MIT 声明不替代第三方许可义务，也不授予第三方品牌、服务或业务授权。

三个对外适配包已开放 npm 发布配置，根工程、内部包与 App 继续保留 `private: true` 以防止意外发布；这些配置不改变 MIT 对本仓库新增代码授予的权利。现有二进制产物仍仅供内部技术验证，正式发行前仍须完成下述许可、签名、公证及安全门禁。

## 首轮直接使用的组件

- **Dimina / `@dimina/compiler`**：Apache-2.0。编译器直接使用官方 npm 发行版，不使用第三方编译器替身。准确版本和 npm integrity 见 `pnpm-lock.yaml`。
- **官方小程序/小游戏模板**：`templates/miniprogram` 来自 [`didi/dimina/examples/miniprogram`](https://github.com/didi/dimina/tree/bbab5e96948d80e102dbbd374012f257aa00cf89/examples/miniprogram)，固定提交 `bbab5e96948d80e102dbbd374012f257aa00cf89`。保留上游 Apache-2.0 许可证和源码中的第三方版权声明；各模板的 `LICENSE`、`UPSTREAM.json` 及目录级 `upstream.json` 记录许可、Studio 补充文件、排除项与文件摘要。示例内已有组件和打包框架依赖仍遵循其自身许可，不能把仓库 MIT 声明覆盖到这些模板或代替完整依赖审核。
- **`@dimina-kit/devkit` 的 Web 容器静态快照**：第三方发行包声明 MIT；其中包含 Dimina 衍生资源，仍须保留上游 Apache-2.0 版权及通知义务。本轮只提取 `fe/dimina-fe-container` 静态资产，不调用该包的编译器、开发服务器或任意 URL 代理。
- **Electron**：MIT 及 Chromium、Node.js 等随包组件许可；保留发行包中的 LICENSE、LICENSES.chromium.html 等文件。
- **Node.js**：MIT 及随发行版提供的第三方许可。工具链装配会单独携带 Node 二进制，正式分发前须补齐该二进制对应的完整 LICENSE。
- **React、Monaco Editor、TypeScript、Vite、esbuild、Zod、Electron Forge**：各包声明的许可及其传递依赖许可，以实际锁定版本为准，不能用本列表替代完整 SBOM/许可清单。

## 官方模板内嵌组件的补充许可

外层 Dimina Apache-2.0 许可证不替代内嵌组件许可。以下通知随本仓库源码保留；复制模板或分发其编译包时，也应一并保留对应通知。

### Vant Weapp

适用目录：`templates/miniprogram/vant/miniprogram_npm/@vant/weapp` 及相关示例。示例依赖声明为 `@vant/weapp ^1.11.7`；以下许可原文核对自 [youzan/vant-weapp v1.11.7 LICENSE](https://github.com/youzan/vant-weapp/blob/v1.11.7/LICENSE)，不将依赖范围视为 vendored 文件精确版本证明。

```text
Copyright 2016-present Youzan

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### WeUI-WXSS

`templates/miniprogram/weui` 中的样式文件保留 `WeUI v2.6.11`、`Copyright 2024 Tencent, Inc.` 与 MIT 文件头。以下完整通知来自 [weui/weui-wxss v2.6.11 LICENSE.txt](https://github.com/weui/weui-wxss/blob/a448d76bfc84b74c0d0f79617d55ad6bb1dff978/LICENSE.txt)，不移除上游同时记录的构建依赖通知。

```text
Tencent is pleased to support the open source community by making WeUI-WXSS available.

Copyright (C) 2017 THL A29 Limited, a Tencent company. All rights reserved.

If you have downloaded a copy of the WeUI-WXSS binary from Tencent, please note that the WeUI-WXSS
binary is licensed under the MIT License.

If you have downloaded a copy of the WeUI-WXSS source code from Tencent, please note that
WeUI-WXSS source code is licensed under the MIT License, except for the third-party components
listed below which are subject to different license terms. Your integration of WeUI-WXSS into your
own projects may require compliance with the MIT License, as well as the other licenses applicable
to the third-party components included within WeUI-WXSS.

A copy of the MIT License is included in this file.

Other dependencies and licenses:

Open Source Software Licensed Under the MIT License:
----------------------------------------------------------------------------------------
1. autoprefixer 6.3.1
Copyright 2013 Andrey Sitnik <andrey@sitnik.ru>

2. gulp 3.8.10
Copyright (c) 2014 Fractal contact@wearefractal.com

3. gulp-less 3.0.2
Copyright (c) 2015 Plus 3 Network dev@plus3network.com

4. gulp-postcss 6.0.1
Copyright (c) 2014 Andrey Kuzmin

5. gulp-rename 1.2.2
Copyright 2013 Hector Guillermo Parra Alvarez

Terms of the MIT License:
--------------------------------------------------------------------
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

`templates/miniprogram/base/pages/lib/weui.wxss` 和 `templates/miniprogram/subpackages/page/common/lib/weui.wxss` 另保留 `weui.js v1.1.0` 与 `Copyright 2016, wechat ui team` 的 MIT 文件头；这些旧样式不应改称 2.6.11。

```text
Copyright 2016, wechat ui team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Taro Todo 内嵌依赖

`templates/miniprogram/taro-todo` 内的 Taro 适配代码、React 代码族、Redux 相关实现及其他已识别组件的补充通知，保存在该目录的 `THIRD_PARTY_NOTICES.txt`，并随被引用的三个 `*.js.LICENSE.txt` 文件一并分发。其中保留各自 MIT、BSD 与 Apache-2.0 完整条款和版权，不将全部内嵌内容改称 Dimina 的 Apache-2.0 或本仓库的 MIT。

组件识别证据、许可来源与摘要记录在 [`scripts/template-licenses/manifest.json`](scripts/template-licenses/manifest.json)。除 React 产物内嵌的 `17.0.2` 外，对照发行版本不是已确认的构建依赖版本。补充文件由本项目整理，不是找回上游缺失的原始提取附件，也不是完整依赖清单或法律合规结论；再次分发前仍需结合实际使用范围核验。原始 bundle 及其他模板运行代码保持不变。

## 本地移动 ZIP 导出新增依赖

- **yazl 3.3.1** 与 **buffer-crc32 1.0.0**：MIT，进入工具服务和 CLI 的打包代码；对应许可原文保留如下，并随本说明进入独立客户端。
- **fflate 0.8.3**：MIT，用于测试中独立解包核对及开发阶段导入固定官方模板，不进入运行时导出实现。`@types/yazl` 仅用于开发类型检查。准确版本及 integrity 见根 `pnpm-lock.yaml`。
- 以下仅记录本次新增依赖，不替代既有组件的完整 SBOM 或发行许可审核。

### yazl 3.3.1 LICENSE

```text
The MIT License (MIT)

Copyright (c) 2014 Josh Wolfe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### buffer-crc32 1.0.0 LICENSE

```text
The MIT License

Copyright (c) 2013-2024 Brian J. Brennan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## 局域网扫码预览新增依赖

- 桌面 QR 图片使用 **qrcode 1.5.4**（MIT），实际运行包含 **pngjs 5.0.0** 与 **dijkstrajs 1.0.3**。以下保留其版权声明及 MIT 授权条款；准确版本见根锁文件，`@types/qrcode` 仅用于开发。
- 配套 App 的 Expo、React Native、相机、文件系统及 safe-area 版本独立记录在 `apps/preview-companion/pnpm-lock.yaml`，不混入桌面发行链。增量摘要使用 **@noble/hashes 2.4.0**（MIT，Copyright (c) 2022 Paul Miller (https://paulmillr.com)），其 LICENSE 随安装依赖保留；App 原生打包仍需完整 SBOM/第三方通知审核。
- API 34 配套构建使用 Expo 51.0.39 / RN 0.74.5。64 KiB 原生桥分块编码使用 **base64-js 1.5.1**（MIT，Copyright (c) 2014 Jameson Little），其 LICENSE 保留在 App 依赖中。RN Gradle 插件的两处构建兼容修正保存在 App 的 `patches/` 并由独立锁文件核验，不删除原许可声明。
- API 34 的 Dimina 源码变体来自固定 Git 对象，保留上游 LICENSE/NOTICE 与 QuickJS、libuv、WAMR 等原生输入；隔离副本的来源和补丁策略记录在 `dimina-api34-source.json`，兼容依赖记录在 `apps/preview-companion/scripts/android-api34-versions.json`。这不是未经修改的官方 SDK 二进制，也不代表完成整个 APK 的 SBOM 或公开发行审核。
- Dimina 原生 SDK 及其运行资源沿用原有来源与再分发边界；本地两个适配包的新增代码采用 MIT，不改变 SDK 及第三方内容的许可义务。内部验证不等于完成包含这些内容的产物公开发行审核。

### 桌面 QR 运行依赖 MIT notices

```text
qrcode: Copyright (c) 2012 Ryan Day
pngjs2 original work Copyright (c) 2015 Luke Page & Original Contributors
pngjs derived work Copyright (c) 2012 Kuba Niegowski
dijkstrajs: Dijkstra path-finding functions. Adapted from the Dijkstar Python project.
Copyright (C) 2008 Wyatt Baldwin <self@wyattbaldwin.com>
All rights reserved. Licensed under the MIT license.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Code - OSS 迁移与发行边界

- 已采纳 [Code - OSS 底座与 Dimina 扩展方案](docs/adr/0002-code-oss-extension.md)。Code - OSS 源码采用 MIT 许可，但实际选定上游提交及随包第三方内容仍须逐项核验、保留 LICENSE/NOTICE；不能把此处规划记作已经完成引入或发行审核。
- 底座已按用户明确授权，通过 `toolchains/code-oss.lock.json` 固定 1.106.3 的实际提交及构建 Node 22.20.0 / npm 10.9.11 / Electron 37.7.0，沿用上游 `package-lock.json`；业务与随包工具的 Node 22.23.5 / pnpm 10.34.9 不变。另以产品配置覆盖名称与标识、移除默认外部扩展下载和未授权服务入口，不将上游源码纳入业务 pnpm 工作区。具体构建和验收状态以[构建说明](docs/architecture/code-oss-build.md)为准；生成可运行内部产物不等于完成正式发行或许可审核。
- 自包含 Dimina 扩展装配携带本仓库 MIT LICENSE、Node 22.23.5 完整 LICENSE、生产依赖内的许可、固定模板来源清单和本说明；这仅补齐该装配的必要来源，不替代完整 SBOM/许可审核。扩展和本仓库模板的新增代码采用 MIT，包保留 `private: true`，装配额外附带内部验证用途声明。
- Microsoft VS Code 产品的品牌、图标、Marketplace、专有扩展及服务不随 Code - OSS 源码许可自动授权，不得默认复用。发行前须确认产品品牌、扩展来源、预装/再分发权及服务使用条件，不以能下载或安装作为授权依据。
- 旧 Electron/Monaco 样机及其许可、验证事实继续保留；新底座的最低 OS/架构与安全支持须独立确认。本次 1.106.3 是用户明确授权的 macOS 12 / Xcode 13.2.1 本机兼容开发与内部验证基线，不声明当前生产安全支持；旧样机或现有 VS Code 可运行不证明本次独立产品已构建或验收。

## Web 快照的适配

`scripts/prepare-preview.mjs` 固定检查 devkit 版本和示例启动代码结构：保留容器实现，移除演示页面的自动启动逻辑，导出容器工厂，由本仓库受限的 `preview-host` 启动。派生资源只生成于忽略提交的 `dist` 目录，不手工修改 `node_modules`。

实际包版本、上游 `diminaGitHash`、资源输入指纹、原始 bundle SHA-256 会生成到 `apps/studio/dist/preview/runtime/provenance.json`。这不是官方独立 Web SDK 发布承诺，不能证明与 DMCC 1.3.3、原生 SDK 或所有业务兼容。后续优先替换成固定官方源码提交构建的、具有明确公共接口的 Web SDK 资产。

## 正式发行前的门禁

1. 核对本仓库新增代码及模板的 MIT 许可声明随分发内容完整保留，移除不应公开的业务源码和凭据。
2. 生成准确到版本的依赖清单/SBOM，收集实际随包内容的 LICENSE/NOTICE，并核验 Web 快照衍生内容。
3. 分平台核对 Code - OSS、Electron、独立 Node、预装扩展、原生模块和资源版本、OS 最低要求及安全支持状态；旧样机的组合验证不替代新底座验证。
4. 在签名、公证和完整许可审核前，打包产物仅用于内部技术验证，不作为正式发行安装包。
