# 本地移动 ZIP：桌面导出与宿主交接

本切片按[最新实施顺序](../roadmap/implementation-plan.md#最新执行优先级与依赖)推进，不新增账号、云构建、上传、签名或发布服务。官方编译器、现有桌面预览及 RN/Expo 安装接口保持原有职责。实际结果与双端阻塞见[验收记录](../acceptance/local-mobile-package.md)。

## 1. 两个导出入口

### 独立桌面客户端

1. 打开并信任工程，执行 `Dimina: Build Project`，等待成功；实时预览的成功构建也可以导出。
2. 执行 `Dimina: Export Mobile ZIP (Last Successful Build)`。
3. 确认弹窗中的运行时 appId 和 buildId，输入版本号与可选版本名，再选择一个尚不存在的 ZIP 路径。
4. 默认路径为工程的 `.dimina/exports/<appId>-<versionCode>.zip`，不会被收入下一次源码快照或触发实时预览自动构建。包路径、版本、buildId 和 ZIP SHA-256 写入 Dimina 输出。

命令导出**当前工具服务会话中明确选定的上次成功构建**，不自动保存或重编译，不将失败构建、未保存编辑或成功之后尚未构建的改动装入包。对话期间工程关闭、服务失效或成功版本改变会拒绝本次导出；重启客户端/服务后需重新构建。即使系统保存框允许替换，内核仍拒绝覆盖已有文件。

### CLI：重新编译后导出

```sh
pnpm cli package "/absolute/path/project" \
  --destination "/absolute/path/exports/app-1.zip" \
  --version-code 1 \
  --version-name 0.1.0
```

`package` 等待本次真实构建成功才导出，不读取旧 active 引用兜底。`--version-code` 为必填十进制整数，范围 `0..2147483647`；`--version-name` 可省略，提供时为 1-100 字符。失败不产生新的成功包声明，SIGINT 同时取消构建/导出。

`--output <dataDir>` 仍指定构建数据目录，默认工程 `.dimina/`，不是 ZIP 路径。`pnpm cli package` 与仓库原有的 `pnpm package` 不同，后者仍构建独立 IDE。CLI 成功输出 `{ buildResult, mobilePackage }` JSON，可据此保存追溯记录。

## 2. 移动安装包契约

ZIP 根目录直接包含生成的 `config.json` 及完整 DMCC 输出，不再包一层 appId 目录：

```text
config.json
main/app-config.json
main/logic.js
main/<compiled page files>
<other compiled assets and subpackages>
```

根配置示例：

```json
{
  "appId": "wx0000000000000001",
  "name": "Dimina Starter",
  "path": "pages/index/index",
  "versionCode": 1,
  "versionName": "0.1.0"
}
```

- appId 使用成功制品的运行时身份，不用平台 `miniAppId` 替代；入口取已编译 `main/app-config.json` 的 `app.pages[0]`，缺失/非法时拒绝猜测。
- 所有编译文件、二进制资源、分包、兼容报告及 source map 原样保留。只新增根配置，不修改原制品或 active 引用；不加入桌面 Web 容器、Node 或源码快照目录。
- 这与“宿主内置包的 ZIP 外放 config.json”不同，也不是在线更新 manifest。编译器生成的 source map 可能带有源码信息，分享前应检查；本地调试包不直接作为生产发行物。
- `artifactDigest` 是原编译树的摘要；返回的 `sha256` 是最终 ZIP 字节的独立摘要。两者不能混用。版本、构建、源码摘要与工具链标识在导出结果中关联，不能用版本号替代内容摘要。

## 3. 原生宿主安装

已有 `react-native-dimina` 调用官方 Android/iOS SDK。Expo 宿主通过独立 Config Plugin 完成原生配置，业务调用仍使用同一 RN 包；不支持 Expo Go，不能把适配包当作已经编译完成的宿主 App。

宿主先将同一 ZIP 复制到其私有可读目录，并核对桌面记录的 ZIP SHA-256。Android 文件选择器的 `content://`、iOS 外部文件 URL 均需经宿主授权读取并复制；桌面绝对路径不能直接传给手机，API 也不接受 URL。

```typescript
import { Dimina } from 'react-native-dimina';

await Dimina.initialize({ debugMode: false });

// localZipPath is an authorized, digest-checked absolute file path on this device.
const installed = await Dimina.installMiniProgram('wx0000000000000001', localZipPath);
const accepted = await Dimina.openMiniProgram({
  appId: 'wx0000000000000001',
  versionCode: installed.versionCode,
  path: 'pages/index/index',
});

if (!accepted) throw new Error('The native launch request was not accepted.');
```

不传 `updateManifestUrl`，不要求云账号、远程 manifest 或上传；SDK 安装接口本身不提供来源授权、SHA-256 参数或可信签名验证，不能省略宿主侧检查。`accepted` 只表示启动请求被接受，不等于首屏或业务 ready。真实接入、工具链及生命周期边界见 [RN 文档](../../adapters/react-native/README.md)与 [Expo 文档](../../adapters/expo/README.md)。

## 4. 导出安全与资源边界

- IPC 只接受已打开工程及该服务最近成功的 buildId，不接受任意制品路径或 appId 覆盖。每次导出重算原制品摘要，归档与摘要使用同一批已核对的字节。
- 拒绝符号链接、特殊文件、路径穿越、根配置冲突，以及大小写/Unicode 规范化后重名或文件/目录祖先冲突；ZIP 不写入工程的未排除源码目录或原制品目录。
- 包内最多 5,000 个文件（含根配置），单个编译文件最多 32 MiB，解压后总量最多 128 MiB；受检内容暂存在有界内存中，惰性分块读取使压缩串行进行，而不是并发创建数千个压缩器。
- 暂存 ZIP 写完后通过同文件系统硬链接无覆盖发布，正常失败/取消清理暂存。文件系统不支持硬链接时明确失败，不改用会暴露半包或覆盖的降级方案。发布后若清理失败，调用可能报错但完整 ZIP 已存在，需先检查文件与摘要，而非直接覆盖重试。
- POSIX 输出路径要求可信所有者及不可被其他用户任意改名的祖先目录，拒绝未保护的共享可写目录。Windows ACL、网络文件系统、恶意同用户进程与崩溃/断电恢复尚未专项验收；这些检查不是安全沙箱或断电持久化证明。
- 服务一次只运行一个导出；导出不阻塞预览、构建取消或关闭请求，关闭服务会中止未完成导出。普通构建和实时预览不隐式压 ZIP，也不改变原有权限/CSP/网络策略。

本地运行不等待云服务，但首次准备开发依赖和原生构建资源仍可能联网。空 PATH 验证不等于已经完成禁网或干净机器验收。
