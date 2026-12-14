# 本地移动 ZIP 首个切片验证

日期：2026-12-05。执行顺序见[实施计划](../roadmap/implementation-plan.md#最新执行优先级与依赖)，格式、操作与宿主交接见[本地移动包说明](../architecture/local-mobile-package.md)。

模板迁移说明：第 3 节的旧模板路径、ZIP 与摘要保留为历史验证证据；该模板源码已删除。当前请使用 `templates/miniprogram/base` 并选择新的 ZIP 文件名重新生成，不能沿用本节旧包摘要。

**本轮结论：真实编译 -> 本地移动 ZIP 的桌面出口已实现并验证，更新后的独立客户端已装配；Android/iOS 完整宿主安装运行仍未验收。** 本文不将 ZIP 解包、桥接替身、命令注册或启动请求返回值记作双端首屏成功，也不声明 G0/G1/G2 通过。

## 1. 环境与实现范围

- 本机 macOS 12 / Darwin 21.6.0，x64；业务 Node 22.23.5、pnpm 10.34.9、官方 `@dimina/compiler` 1.3.3、TypeScript 6.0.3。
- 独立 IDE 沿用 Code - OSS 1.106.3 / `bf9252a2fb45be6893dd8870c0bf37e2e1766d61`、Electron 37.7.0，未更换底座或修改 IDE 内核。
- `packages/tool-core/src/mobile-package.ts`：检查制品摘要、生成原生根配置、完整归档、ZIP SHA-256、无覆盖发布、有界分块压缩与中止。
- `packages/contracts`、`apps/tool-service`：严格 `artifact.export` IPC，只授权服务最近成功的构建；导出不阻塞预览/取消/关闭请求。
- `apps/vscode-extension`：新增 `dimina.exportMobilePackage`，明确导出上次成功构建；`apps/cli`：新增 `package`，本次真实编译成功后导出。旧 build、实时预览、网络权限及移动适配器逻辑未改变。
- 新增 yazl 3.3.1、buffer-crc32 1.0.0，以及测试用 fflate 0.8.3；许可记录见根 `THIRD_PARTY_NOTICES.md`。未引入云服务、账号或生产签名。

## 2. 已执行验证

以下命令使用隔离的业务 Node/pnpm，不升级全局环境：

```sh
pnpm check
pnpm test:mobile-package
pnpm test:tool-service
pnpm code-oss:assemble
pnpm code-oss:package-built
pnpm code-oss:verify
pnpm test:code-oss-runtime --payload "out/code-oss/darwin-x64/Dimina Studio.app/Contents/Resources/app/extensions/dimina-tools"
pnpm test:code-oss-ide
```

实际结果：

- **类型检查、186 项测试与构建通过**：TS 测试 169 项、脚本测试 17 项。新增检查覆盖完整归档、运行时/平台身份区分、原制品及 active 不变、重复导出一致、篡改/配置冲突拒绝、源码路径/符号链接/覆盖拒绝、同路径竞争、版本边界、压缩中止与共享目录保护、服务授权/失效/关闭。
- **真实打包 CLI 通过**：直接以 Node 执行 `apps/cli/dist/main.mjs`，不是 tsx 源码入口。验证 help、官方 DMCC 编译、版本 0、JSON 结果、独立 ZIP 解包、文件字节与摘要、覆盖失败保留。同时覆盖新增 CommonJS ZIP 依赖在 ESM CLI 中的加载边界。
- **真实 IPC 导出通过**：独立 Node 工具服务创建/打开模板、调用官方编译器、核对成功制品、拒绝伪造 buildId、导出 ZIP、独立解包并逐文件核对，验证独立 ZIP 摘要及已有文件不覆盖。
- **实际安装资源自包含通过**：从更新后 `.app` 取出内置扩展，复制/移动到仓库外含空格的路径，以空 PATH 使用随包 Node、模板、编译器和 TypeScript 完成真实编译与移动 ZIP 导出。ZIP 写入实现未依赖系统 zip 命令或仓库里的生产资源。它不替代禁网或干净机器验证。
- **独立 IDE GUI 回归通过**：使用临时 profile 和普通 User 验证扩展，从真实 `.app` 启动；内置扩展激活，11 个业务命令（含导出命令）注册，真实模板编译、TS2322 问题定位及失败保留旧制品通过，进程正常退出 0。受控 fixture 关闭了临时实例信任限制，未验收真实信任提示/拒绝。
- **产品校验通过**：`.app` 内工具服务、扩展、运行资源及受控桌面适配摘要匹配。产品仍为内部未签名构建；未更新旧 IDE 发行 ZIP。

GUI 冒烟只检查导出命令注册，没有代替用户完成确认弹窗、版本输入及保存框；这些交互仍需人工验收。没有重新宣称既有未定位原生崩溃已修复，也没有补造长时间稳定性证据。构建仍有既有 chunk 大小及上游 peer 警告，未为本需求升级固定上游依赖。

## 3. 可交接的实际模板包

- 路径：`out/mobile/basic-miniapp-local-1.zip`。
- 大小：5,004 字节。
- 运行时 appId：`wx0000000000000001`。
- 版本：`versionCode: 1`，`versionName: "0.1.0"`，入口 `pages/index/index`。
- buildId：`4a039ce7-3e84-48c2-b8a1-761ce3b3cf32`。
- 编译树摘要：`174ec80ef7fa5c168fbbdc36835decb3f0c35a05904956ecf7e4225e9a939652`。
- 源码快照摘要：`e8f383973896dcb48c949ce14abaa59162e66f49ce53f64ee8a8597eee37abb4`。
- **ZIP SHA-256**：`9c3cbfe14b2bcea9db9652a30a122489b2c6230c1d9021a6e09031e50549d5b4`。

实际使用已打包的 CLI 生成：

```sh
node apps/cli/dist/main.mjs package templates/basic-miniapp \
  --destination out/mobile/basic-miniapp-local-1.zip \
  --version-code 1 --version-name 0.1.0 \
  --output .cache/mobile-package-build
```

命令再次执行会明确拒绝覆盖，复验须选择新文件名。早先开发验证生成的 `out/mobile/basic-miniapp-1.zip` 不是本节的最终证据包，勿混用摘要。正式交接时应在设备复制后重新核对本节 ZIP 摘要；摘要是完整性记录，不是可信签名或包授权。

## 4. 当前兼容组合与阻塞

- **macOS 12 / x64 + Node 22.23.5 + DMCC 1.3.3 + 本地移动 ZIP**：本轮模板、CLI、私有 IPC、随包资源和命令注册验证通过，范围仅为本文步骤。
- **Android + RN 适配包 0.4.0 + 官方 SDK `387e09833214ab9a8efefcb623cdf213b26400c3`**：已有真实安装 API，根配置与所需文件按固定源码契约核对；完整 SDK/引擎依赖、实际宿主构建及 ARM64 真机运行未验收。API 26+、Java 17、Kotlin 编译器至少 2.4.20、compileSdk 至少 35 等仍须与宿主对齐；固定 JitPack 可用性未获证据，不改用漂移版本或旧 AAR。
- **iOS + 同一 RN 适配包/SDK 提交**：本轮 `xcodebuild -version` 实际返回 Xcode 13.2.1 / 13C100，低于 SDK 的 Xcode 16+ / Swift tools 6 要求，当前构建机阻塞。最低 iOS 取 SDK 14 与具体宿主要求的较高值；Pods + SPM、JSSDK 资源、实际设备安装和首屏未验收。
- **Expo Config Plugin 0.1.0**：复用同一 RN 适配器及原生 SDK；现有 prebuild/包边界记录不转移为本轮原生构建或设备通过结果，不支持 Expo Go。
- **其他桌面 OS/架构、Windows ACL、网络文件系统与跨 Node/zlib/ICU 的 ZIP 字节一致性**：本轮未验收。不得从本机 ZIP 结果推导其他组合、全部微信 API 或真实业务兼容。

## 5. 下一步退出条件

落实一个实际宿主工程、受支持的双端构建环境和授权设备后，**用同一 ZIP、同一摘要**分别完成安装、首屏、点击交互、返回/隐藏再开、前后台与宿主重启；覆盖同版本替换、升级/降级、错误 appId/损坏包保留旧包、权限拒绝及卸载保留/清除数据。手机端文件选择/复制和摘要检查入口尚未在真实宿主落地，本轮未创建未经构建验证的空宿主壳。

2026-12-06 后续进展：独立 Expo 配套 App 已在 API 34 兼容组合下从固定源码重编 Android SDK/QuickJS，生成并校验 `out/mobile/Dimina-Preview-api34-arm64.apk`，原上游工作区保持干净。扫码确认、流式下载与安装前摘要检查已有实现，但当前没有连接设备，仍不将 APK 构建成功转记为安装/首屏验收；iOS 构建机阻塞不变。具体版本、摘要、复现命令与限制见[后续扫码记录](lan-device-preview.md#4-api-34-实际-apk-构建2026-12-06)，不覆盖本文首个 ZIP 切片的历史结果。

桌面真实业务、受控网络、兼容组合扩展及稳定性/发行验证按路线并行；没有为跑通模板放宽 CSP 或网络。双端本地链路可复现后再建设最小账号、应用、测试制品及授权预览服务，之后才进入审核签名、发布回滚与管理台，最后生产运营和 SaaS。
