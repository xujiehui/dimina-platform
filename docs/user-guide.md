# Dimina Platform 使用手册

本手册说明源码开发、项目创建、桌面预览、移动包导出和宿主接入。项目概览见 [README](../README.md)，构建产物的获取方式见 [GitHub Actions](github-actions.md)。

当前为开发阶段工具。Web 预览、JS 导出、原生构建与真机运行是不同的验证层次；请结合各模块的兼容要求使用，不将构建成功视为生产验收。

## 1. 准备开发环境

根工程和适配包使用 Git、Node.js **22.23.5** 和 pnpm **10.34.9**。首次安装依赖需要网络；桌面底座、Android 和 iOS 构建另有原生工具链要求。

```sh
git clone https://github.com/xujiehui/dimina-platform.git
cd dimina-platform
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` 依次执行类型检查、根测试和业务源码构建，不生成完整独立 IDE。当前 Windows 根检查仍有已知兼容问题，建议先在 Linux 或 macOS 上使用本地开发流程。

`adapters/*`、`apps/preview-companion` 和 `apps/expo-examples` 是独立 pnpm 工作区。根目录安装不会安装它们的全部开发依赖，应按对应 README 分别冻结安装。

构建数据、依赖和 SDK 缓存不提交 Git。不要将访问令牌、签名材料、真实二维码票据或个人路径配置写入项目源码，详见 [安全说明](../SECURITY.md)。

## 2. 使用 CLI

以下命令均在仓库根目录执行。CLI 当前通过仓库源码使用，不要求先安装全局 npm CLI 包。

### 检查工具链与模板

```sh
pnpm cli doctor
pnpm cli templates
pnpm cli help
```

`doctor` 检查当前 Node 和官方编译器版本，不验证 Android/iOS 原生工具链。编译调用固定的 `@dimina/compiler`，不会自动运行导入工程的安装脚本或自定义编译脚本。

### 创建和编译项目

```sh
# 默认使用官方 base 模板
pnpm cli create ../my-miniapp
pnpm cli build ../my-miniapp

# 选择小游戏模板
pnpm cli create ../my-game --template air-battle
pnpm cli build ../my-game

# 自定义构建数据目录，而非移动 ZIP 目标路径
pnpm cli build ../my-miniapp --output ../build-data/my-miniapp
```

创建目标目录必须尚不存在，不覆盖已有目录。编译成功返回构建和制品信息；失败或取消不会替换最近的成功制品。CLI 默认将数据写入项目的 `.dimina/`。

- `sources/`：本次编译使用的源码快照。
- `artifacts/`：完整成功制品。
- `active/`：最近成功版本的引用。
- `staging/`：构建中的临时输出。

### 导入已有工程

项目根目录需要合法的 `studio.project.json`，例如：

```json
{
  "schemaVersion": 1,
  "name": "My Mini App",
  "miniAppId": "my-miniapp",
  "sourceRoot": "."
}
```

同时保留小程序或小游戏自身的源码与配置。当前仅支持 `sourceRoot: "."`；平台 `miniAppId` 与运行时 appId 不同，运行时身份取自工程的 `project.config.json`，不能互相替代。

### 官方模板与同步

内置 `base`、`host-appearance`、`mpx-demo`、`subpackages`、`taro-todo`、`vant`、`weui` 和 `air-battle` 八个上游示例。默认模板为 `base`；`air-battle` 是小游戏，沿用 `game.js` / `game.json` 入口。

模板位于 `templates/miniprogram`，来源提交及逐文件 SHA-256 记录在 `upstream.json`。新建项目使用仓库内的固定快照，不联网拉取浮动 main。实际业务应自行确认并替换示例 AppID。

维护者需要重新导入时，在已配置 GitHub CLI 的环境运行：

```sh
node scripts/sync-miniprogram-templates.mjs
```

可通过 `GH_EXECUTABLE` 指定 `gh` 的路径。同步会核对来源与本地受管文件，拒绝覆盖未知或已修改内容；更新上游版本应审查固定提交、排除项和许可证，不直接改写导入文件。

```sh
# 在临时工程中逐个真实编译
pnpm test:templates

# 额外启动最多十分钟的受限小游戏预览
pnpm test:templates --serve-game
```

Vant 原示例缺少独立微信类型环境，严格类型检查仍会报错。该模板可以创建，但不能将全部模板验证标记为通过。示例 App 的离线资源准备使用官方编译器诊断，不取消 IDE 的独立类型检查。

模板内第三方许可及补充通知的证据见 [模板许可说明](../scripts/template-licenses/README.md)。补充通知不是找回缺失的原始构建附件，也不等于完整 SBOM 或合规结论。

## 3. 构建与启动独立 IDE

Dimina Studio 使用 **Code - OSS + 预装业务扩展 + 独立 Node 工具服务**。源码扩展窗口和旧 Electron 样机不能替代该独立产品。

### 从 Actions 获取开发构建

在 GitHub Actions 中选择 `Standalone Code OSS product`，手动运行目标分支。工作流提供 Linux x64、macOS Intel 和 macOS ARM64 的本机构建，产物包含 `.tar.gz` 和 SHA-256。

从成功运行的 Artifacts 下载后，先核对归档摘要并保留解压后的执行权限和目录结构。这些是未签名、未公证的开发构建，不是正式安装器；不要通过全局关闭系统安全保护来运行未知产物。

Android APK 和 npm 归档的构建入口不同，完整说明见 [Actions 文档](github-actions.md)。

### 从源码构建

先准备 Git LFS、GitHub CLI、平台原生构建工具及足够磁盘。首次完整底座构建要求至少 16 GiB 可用空间；先阅读 [底座构建说明](architecture/code-oss-build.md)，不要绕过资源或版本检查。

业务资源使用 Node **22.23.5** / pnpm **10.34.9**：

```sh
pnpm check
pnpm code-oss:prepare
pnpm code-oss:assemble
pnpm test:code-oss-runtime
```

底座使用独立的 Node **22.20.0** / npm **10.9.11**，不覆盖全局工具版本：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs doctor
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs build
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs verify
```

在业务工具链环境中启动已构建产品：

```sh
pnpm dev
```

最终产物位于 `out/code-oss/<platform>-<arch>`。`pnpm dev` 只启动这个产物；不存在时明确失败，不回退到系统 VS Code 或旧样机。首次依赖和底座准备仍需要网络。

只修改业务扩展且已有匹配的完整底座时，可重新装配，不必重编底座：

```sh
pnpm code-oss:assemble
pnpm code-oss:package-built
pnpm code-oss:verify
```

此流程只适用于缓存产品与锁定提交一致的情况。`code-oss:compile` 可在完整依赖已经安装后继续底座编译；它不替代首次完整构建。

## 4. 创建、打开和编译工程

通过命令面板执行：

- `Dimina: Create Project`：选择模板和新目录。
- `Dimina: Open Project`：打开已有工程。
- `Dimina: Build Project`：编译所选工程。
- `Dimina: Cancel Build`：取消当前构建。
- `Dimina: Show Build Output`：查看编译日志。

仅对明确可信的工程启用工作区信任。未信任工作区和虚拟文件系统不开放工具执行；构建前只保存所选项目中已打开的脏文件，不会纳入未命名、未保存的文档。

编译由独立 Node 工具进程执行，不使用 extension host 的 Node，不继承完整环境或账号凭据。日志进入 Dimina 输出面板，带文件位置的诊断进入问题面板。

标题栏下的中文操作栏提供编译、编译并真机预览、预览成功构建、取消、停止分享、模拟器、调试器、Chat 和项目指南入口。

“预览成功构建”分享明确选定的上次成功版本，不暗中重编译；“编译并真机预览”先保存并等待本次成功，不在失败后回退分享旧包。

## 5. 桌面实时预览

1. 打开并信任包含 `studio.project.json` 的工程。
2. 执行 `Dimina: Open Live Preview`，右侧模拟器会打开并编译首帧。
3. 保存 JS、TS、WXML、WXSS、JSON 或资源文件后自动重新编译；磁盘修改也会触发。
4. 使用模拟器中的“编译”“重载”“自动编译”控制刷新，按需调整视口和缩放。
5. 执行 `Dimina: Stop Preview` 或关闭模拟器，释放监听和预览会话。

连续修改会合并处理；构建期间的新修改等待当前任务结束，不并发堆积。失败时保留上次成功画面，并在状态、问题和输出面板说明原因。

这是重新编译并重启 Web 运行时，不是保留内存状态的 HMR。计数器等运行状态会重置；桌面 Web 预览不等于完整微信环境、原生能力或所有微信 API 兼容。

默认布局为左侧文件树、中间编辑器与底部调试器、右侧全高模拟器，以及按需打开的 Chat。模拟器与 Chat 可独立显隐；切换 Chat 不会停止模拟器。

## 6. 调试器

使用 `Dimina: Show Debugger` 或模拟器工具栏按钮打开调试器。当前面板包括：

- **Wxml**：实际 Web 元素树、筛选、拾取，以及 Styles / Computed / Dataset；不是 WXML 源码 AST。
- **Console**：逻辑层、渲染层和宿主日志；支持级别筛选、清空与跨重载保留。
- **Sources**：实际加载的编译脚本、无条件断点、暂停/继续、单步、调用栈与只读作用域。
- **Network**：附加调试器后的真实请求、状态、耗时和有界正文；不补造历史请求或提供网络代理。
- **Performance**：运行目标的 V8 CPU 采样及 `.cpuprofile` 导出，不是完整浏览器性能时间线。
- **Memory**：JS 堆用量和分配采样，支持 `.heapprofile`；不是完整堆快照。
- **AppData**：按需只读查看 App 全局数据和当前页面数据，不执行 getter 或业务 `toJSON`。
- **编译日志**：与运行时 Console 分开保留的构建状态、输出和诊断。

日志与快照有大小及数量上限，导出需要明确操作。尚不提供完整 source map 断点映射、任意表达式求值、Watch 或真机调试；具体边界见 [调试器架构](architecture/runtime-debugger.md)。

## 7. 导出本地移动 ZIP

### CLI：本次编译成功后导出

```sh
pnpm cli package ../my-miniapp \
  --destination ../exports/my-miniapp-1.zip \
  --version-code 1 \
  --version-name 0.1.0
```

目标必须是尚不存在的 `.zip` 文件，不得写入会被编译的源码目录。`--version-code` 为必填十进制整数，范围 `0..2147483647`；版本名可省略。

`--output` 仅设置构建数据目录，不是 ZIP 路径。`pnpm cli package` 导出小程序包，根命令 `pnpm package` 构建独立 IDE，两者不同。

### 桌面：导出最近成功构建

执行 `Dimina: Export Mobile ZIP (Last Successful Build)`，确认 appId 和 buildId，输入版本并选择新文件。该入口不自动保存或重编译，只导出当前工具服务会话的最近成功制品。

ZIP 根目录包含 `config.json` 和完整编译产物，不额外包一层 appId。结果附带 SHA-256；宿主需先将包复制到设备的授权可读目录，核对摘要后再安装。

`installMiniProgram()` 接受设备上的绝对文件路径，不接受桌面路径、HTTP URL、`file://` 或 `content://`。宿主负责来源授权和摘要检查；启动请求被接受不等于业务首屏就绪。

详细格式、版本、输出保护与宿主调用示例见 [移动 ZIP 契约](architecture/local-mobile-package.md)。

## 8. 局域网扫码预览

先按 [Dimina Preview 文档](../apps/preview-companion/README.md) 构建并安装原生配套 App。不支持 Expo Go；JS bundle 导出不能代替原生 App 安装。

1. 将手机与电脑接入同一可信局域网。
2. 桌面构建成功后执行 `Dimina: Preview on Device (LAN)`。
3. 选择手机可达的本机私网 IPv4，核对版本并确认分享。
4. 使用 Dimina Preview 扫码，核对来源后确认下载。
5. App 校验长度和 SHA-256 后，调用 Dimina SDK 安装并发送启动请求。

票据有效期为五分钟。执行 `Dimina: Stop Device Preview`、关闭二维码面板或等待到期可撤销后续下载，不会卸载手机上已安装的包或撤销已复制的代码。

Web 模拟器仍仅监听 `127.0.0.1`；扫码另启绑定所选私网地址的限时单 ZIP 服务，不开放源码、文件浏览或工具控制接口。

该传输使用未加密 HTTP，仅供可信网络调试。二维码是短期秘密，摘要不是生产签名或设备认证；不要在公开日志、Issue 或截图中暴露完整票据。

扫码、相机与网络权限、首屏、返回和前后台行为仍需设备验收。协议与既有验证范围见 [局域网预览记录](acceptance/lan-device-preview.md)。

## 9. 原生宿主与离线示例

三个适配包的详细 SDK 准备、Android/iOS 接线、配置迁移和专项验证见 [原生宿主接入手册](native-integration.md)。

- [React Native 适配器](../adapters/react-native/README.md)：JS API、Legacy Bridge / TurboModule、Android 与 iOS 手动接入。
- [Expo Config Plugin](../adapters/expo/README.md)：从已安装 RN 包读取接入资源并配置原生工程；业务 API 仍由 RN 包提供。
- [可选导航增强](../adapters/wechat-navigation/README.md)：独立准备导航样式定制 SDK，未启用时保持基础接入方式。
- [Dimina Examples](../apps/expo-examples/README.md)：内置全部八个模板的独立 Expo App，与扫码预览伴侣用途不同。

Android / iOS 使用各自要求的 SDK、编译器和宿主配置。配套 App 的 API 34 源码变体不是普通预编译 SDK 的通用降级方案，不应照搬其工具版本来绕过基础包门禁。

三个适配包的发布预演和真实 npm 上传步骤见 [发布说明](npm-publishing.md)。先完成各包依赖安装；默认 `pnpm publish:npm` 仅测试、打包和预演，不上传 registry。

## 10. 开发验证与扩展联调

根工程验证：

```sh
pnpm check
pnpm test:tool-service
pnpm test:mobile-package
pnpm test:device-preview
```

后三项需要已构建业务源码；局域网检查需要可用的真实私网接口。它们不启动真实手机，也不替代设备验收。

已有完整 IDE 产物时，在具备桌面会话的环境执行：

```sh
pnpm code-oss:verify
pnpm test:code-oss-ide
pnpm test:code-oss-startup
pnpm test:code-oss-preview
DIMINA_DEBUGGER_SMOKE=1 pnpm test:code-oss-preview
```

GUI 冒烟使用隔离的临时 profile 和工程，不应对用户的工作工程执行。测试夹具中的信任设置不能当作产品信任交互已验收。

仅需要扩展源码联调时，可使用已安装的 VS Code `code` 命令：

```sh
pnpm dev:extension
```

该入口构建扩展并打开开发窗口，不是独立 IDE。独立模拟器和产品原生布局须在已装配客户端验证；`pnpm build:extension` 可单独重建联调入口。

`dev:legacy` / `package:legacy` 保留旧 Electron 样机回归，产物不是 Code - OSS 产品。不要将其结果作为独立 IDE 的发行证据。

## 11. 常见问题与支持边界

- **`pnpm dev` 提示缺少产品**：先下载对应开发构建或完成底座构建；仅运行 `pnpm build` 不会生成独立 IDE。
- **创建工程失败**：确认目标尚不存在，工程路径不是符号链接，且配置满足 `sourceRoot: "."` 等约束。
- **模板编译失败**：先区分类型诊断与官方编译器诊断；Vant 的独立类型环境问题仍未解决，不应删除源码或关闭检查。
- **手机无法连接**：确认同一可信局域网、地址选择、路由、防火墙和票据有效期，不通过放宽全部网络权限规避。
- **原生宿主不能启动**：确认已完成原生构建、SDK/JSSDK 准备与注册；Metro、Fast Refresh 和 OTA 不能安装缺失的原生模块。
- **平台测试失败**：保留错误和验证范围，查阅对应 workflow；不要把配置存在、未执行或跳过的检查写成通过。

已知 Windows 兼容性、完整 iOS 构建、真机运行和发行审核仍有缺口。问题反馈入口见 [贡献指南](../CONTRIBUTING.md)，安全问题按 [SECURITY.md](../SECURITY.md) 私密报告。

本地子进程隔离、工作区信任、路径校验和 CSP 不是操作系统级沙箱。源码及运行资源的许可边界见 [第三方组件与分发说明](../THIRD_PARTY_NOTICES.md)；正式分发需另行完成许可、安全与签名审核。
