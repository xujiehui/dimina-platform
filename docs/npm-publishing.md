# npm 适配包发布

当前允许发布的包均位于独立工作区，按依赖顺序为：

1. `react-native-dimina`：RN 原生桥接与 JS API。
2. `expo-dimina-plugin`：使用 RN 包的 Expo 工程配置。
3. `dimina-wechat-navigation`：可选的导航增强，使用已安装的基础包。

三个包已移除 `private: true`，当前待发布版本为 `0.1.1`；`publishConfig` 显式指定 npm 官方 registry、公开访问和默认 `next` 标签。根工程、CLI、内部库与 App 继续保留发布保护。修改发布配置不等于已经发布，也不改变各包 README 中的原生兼容性与许可限制。

## GitHub Actions 构建

`Build npm adapters` 工作流在适配包或发布脚本变更时自动运行，也支持手动触发。Linux / macOS 分别执行测试、Codegen、打包预演及仓库外安装检查，并上传 `npm-adapters-<OS>-<ARCH>`，保留 7 天。它不需要 npm token，也不执行真实上传；完整触发和产物说明见 [Actions 构建说明](github-actions.md)。

## 环境准备

使用 Node.js 22.23.5、npm 和 pnpm 10.34.9。在根目录及三个适配包目录分别执行 `pnpm install --frozen-lockfile`，因为根工作区不安装适配包的独立开发依赖。脚本不会自动安装依赖、修改版本、提交或推送 Git。

## 默认预演：不上传

在仓库根目录执行：

```sh
pnpm publish:npm
# 等价的显式预演
pnpm publish:npm --dry-run
```

依次运行所选包的测试、RN Codegen，以及 `npm pack`。RN 的 `prepack` 会构建 `lib`，脚本检查发布入口、类型、LICENSE 和 README 等必要文件。所有包准备完成后，针对实际 `.tgz` 执行 `npm publish --dry-run`，不上传，也不要求先登录。

每次运行的包保存到独立的 `out/npm/release-*` 目录，脚本会打印路径；该目录不提交 Git。发布及预演都使用已打包的文件并校验 SHA-512，不重新对目录执行发布生命周期脚本。

可以选择部分包，参数可以重复；即使参数顺序相反，也按上述依赖顺序执行：

```sh
pnpm publish:npm --package react-native-dimina --package expo-dimina-plugin
pnpm publish:npm --package dimina-wechat-navigation --tag next
```

单独发布后续包前，请确认其 peer 范围内的基础包已在 npm 上存在；脚本不会自动发布未选中的依赖。

## 显式上传

先审查本次变更、完成原生兼容性和许可确认，并提交到 Git，确保工作区干净。登录具有目标包发布权限的 npm 账号，按 npm 要求完成 2FA：

```sh
npm login --registry=https://registry.npmjs.org/
pnpm publish:npm --publish
```

仅 `--publish` 会上传。脚本先完成整批包的测试、打包和预演，再检查 Git 干净状态、npm 登录态，以及每个精确版本是否已存在。网络或权限错误不会被视为版本可用；已有版本会终止整批上传，不尝试覆盖。

默认发布到 `next`，需要显式安装 `包名@next`，不将预览版本隐式推到 `latest`。确认可作为默认版本后，可以显式选择标签：

```sh
pnpm publish:npm --publish --tag latest
```

本命令只适用于尚未发布的版本；对已经存在的版本提升标签应另行审查后使用 `npm dist-tag add 包名@版本 latest --registry=https://registry.npmjs.org/`，不要重发同一版本。

## 失败与版本管理

npm 不提供多包事务。测试或打包失败会在首次上传前终止；如果上传中途失败，已经成功发布的包不会自动撤销。核实 npm 上的实际状态后，用 `--package` 只选择尚未发布的包重试，不要依赖自动 unpublish 或自动回滚。

脚本始终读取各包自己的版本，不强制同步版本号。更新版本时同时核对 Expo / 导航的 peer 范围、锁文件与兼容声明。发布前仍需审核 tarball 与第三方许可；单元测试、代码生成和 prebuild 不等于原生 SDK 完整构建或真机验收。被条件跳过的 Gradle / Swift 专项应在具备工具链的环境单独执行。
