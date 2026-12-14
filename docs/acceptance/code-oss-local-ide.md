# 本机独立 Code - OSS IDE 构建与运行验证

- 日期：2026-12-04。
- 环境：macOS 12.7.6 / x64，Xcode 13.2.1 / Apple Clang 13.0.0。
- 状态：**本机完整应用、预装扩展、真实 GUI 编译与诊断验证通过**；不是正式发行或 G0/G1 整项验收。
- 架构：[ADR 0002](../adr/0002-code-oss-extension.md)，继续采用 Code - OSS + Dimina 业务扩展 + 独立工具服务，不使用旧样机或系统 VS Code 替代成品。

## 1. 产物与工具链

- 应用：`out/code-oss/darwin-x64/Dimina Studio.app`，本轮约 657 MiB。
- ZIP：`out/code-oss/Dimina-Studio-1.106.3-darwin-x64.zip`，包含应用及 `dimina-code-oss-build.json`；摘要见同名 `.zip.sha256`。
- 底座：Code - OSS **1.106.3**，提交 `bf9252a2fb45be6893dd8870c0bf37e2e1766d61`。
- 构建：Node **22.20.0**、npm **10.9.11**、Electron **37.7.0**。
- 随包工具：Node **22.23.5**、DMCC **1.3.3**、TypeScript **6.0.3**；不依赖用户全局 Node、pnpm 或另装微软 VS Code。
- 本机采用完整未压缩任务 `vscode-darwin-x64`，回执 `minified: false`、`status: unsigned-internal-build`。只不做生产符号混淆/压缩，保留类型检查、内置扩展和原生模块，不是仅转译样机。

在项目根目录打开：

```sh
open "out/code-oss/darwin-x64/Dimina Studio.app"
```

## 2. 实际构建与检查

1. 完整 `npm ci` 成功，包括 root/build/extensions/remote/test 依赖和所有本机原生模块。
2. 完整工作台源码编译报告 **0 errors**，内置扩展、主进程、编辑器、终端宿主、文件监听和扩展宿主入口打包成功。
3. 上游 `vscode-darwin-x64` 产品任务退出 0；本项目预装 Dimina 后，产品身份与关键随包资源摘要校验通过。
4. 使用**产物自己的** `Contents/Resources/app/bin/code --version`，返回 `1.106.3`、锁定提交和 `x64`，未调用系统 `code`。
5. `pnpm typecheck && pnpm test` 通过：36 项 TS 测试 + 6 项底座脚本测试，共 **42 项**。
6. `pnpm test:code-oss-runtime` 在仓库外移动 payload、清空 PATH，使用随包 Node、服务、模板、标准库及官方 DMCC 真实编译通过。
7. 最终 `verify`、真实产品 GUI 冒烟和 ZIP CRC 检查均退出 0；没有用占位成功或测试替身替代实际编译。

关键命令：

```sh
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs compile
npx --yes --package=node@22.23.5 --package=pnpm@10.34.9 pnpm code-oss:assemble
npx --yes --package=node@22.20.0 --package=npm@10.9.11 node scripts/code-oss.mjs package-built
node scripts/code-oss.mjs verify
pnpm test:code-oss-ide
```

`compile` 复用本轮已完整安装并核验的依赖，未跳过类型检查。首次安装与构建仍使用 `build`，两者的版本、磁盘及来源门禁见[构建说明](../architecture/code-oss-build.md)。

## 3. 真实 GUI 集成证据

`tests/code-oss-ide-smoke.mjs` 启动实际 `.app/Contents/MacOS/Electron`，使用仓库外临时工程、独立 profile/extensions 目录及一个普通 User 验证扩展；没有传入 `--extensionDevelopmentPath` 或测试专用底座。验证扩展只调用产品内置 Dimina，不替代其实现。

- `dimina-local.dimina-tools` 从应用内 `extensions/dimina-tools` 发现并激活，注册五个实际 Dimina 命令。
- 通过 `dimina.build` 编译随包模板，并增加有效 TS 根文件，实际加载随包 TypeScript 标准库。
- 检查完整产物、源码快照和内容摘要；实际运行时 appId 为 `wx0000000000000001`，产物 SHA-256 为 `174ec80ef7fa5c168fbbdc36835decb3f0c35a05904956ecf7e4225e9a939652`。
- 将 TS 文件改为字符串变量接收数字，再次通过实际命令构建；问题面板得到 `Dimina (typescript)` 的 **TS2322**，位置为第 1 行、第 7 列。
- 类型失败没有新增或覆盖成功激活清单，旧制品摘要保持一致，临时构建目录清理完成。
- 实际应用和扩展宿主退出码为 0；临时验证扩展、profile、工程和构建数据在测试后清理。

受控 fixture 仅在该临时实例使用 `--disable-workspace-trust`，未更改产品默认配置。因此本轮**不声称验证了信任提示或拒绝交互**。自动截图工具启动超时，本轮未保存成品截图；GUI 运行结论来自真实进程及扩展集成脚本，不是视觉比对。

## 4. 本轮必要适配与受控副作用

- 经用户明确确认，清理旧版底座缓存、失败下载和旧样机打包输出；另经确认使用系统工具回收约 5 GiB 本地备份快照，实际回收两份旧快照。当前业务、模板、1.106.3 源码和随包工具未删除，未修改全局 Node/pnpm 或 npm 缓存权限。
- macOS 编译增加 `<optional>` 预包含，修正锁定 `policy-watcher` 的头文件遗漏；真实源文件已做失败/成功对照，未禁用原生功能。
- 两处底座构建配置显式绑定同提交的 `vscode.d.ts`，消除外层新版 `@types/vscode` 污染；未跳过类型检查或修改 API 声明。
- 安装脚本仅移除上游自动写入 Git 配置的两条语句；其余安装过程保留，未修改 IDE 内核运行逻辑。
- Code - OSS 的本机扩展存储使用 `vscode-userdata` 包装本地文件路径。业务扩展只对本机桌面、空 authority、绝对本地路径支持此映射；未知/远程/虚拟存储仍拒绝，新增聚焦回归检查通过。

## 5. 未完成范围

本构建未签名、未公证，采用旧版兼容底座；上游依赖仍有 high/critical 审计报告，未自动升级依赖，不声明生产安全支持或公开分发授权。Windows、arm64、干净机器、升级、信任提示、新建/打开对话框和诊断点击等完整人工流程仍待验收。

Dimina 模拟器、逻辑断点、真机联调、原生 SDK、账号上传发布及运行时预览迁移未完成。当前只证明本机独立 IDE 与已实现工具链闭环，不将旧样机预览证据或本轮构建成功转为 G0/G1 通过。
