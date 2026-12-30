# Apple 自动构建与发布

用户从[云待办官网](https://www.yunle.fun/apps/todo)下载。以下操作面向维护者。

## 云栈联合候选版

本轮 iOS 1.0 (27) 和 macOS 1.0 (7) 使用[同一份更新说明](../CHANGELOG.md)。发布前按[双端回链验收步骤](https://github.com/YunLeFun/cms/blob/main/apps/ios/Distribution/simulator-acceptance.md#云待办跨设备回链)分别从 Mac 和 iOS 发起提醒，核对任务同步、草稿正文和续写结果。测试账号需先取得专用站点的编辑权限。

## 日常验证

[Apple CI](https://github.com/YunLeFun/todo/actions/workflows/ci-apple.yml) 在相关 PR、合入 main 或手动运行时，使用 GitHub 托管的 Mac 编译并测试两端。每个任务成功后，在 Actions 的 Artifacts 中保留 7 天。

| 产物 | 用途 |
| --- | --- |
| `yuntodo-ios-debug` | iOS 模拟器 Debug 应用，含小组件和分享扩展，无法安装到真机 |
| `yuntodo-macos-debug` | macOS Debug 应用，使用临时签名，供开发验证 |

公开仓库的 CI 产物只包含测试应用。正式 IPA、归档、描述文件、密钥及上传回执不作为公开下载产物。

## 手动发布

从 [Apple Release](https://github.com/YunLeFun/todo/actions/workflows/release-apple.yml) 选择 **Run workflow**。使用 `main`，一次选择一个平台。每次都先跑两端测试。

- **verify** 为默认模式，执行所选平台的无签名 Release 归档，核对应用标识、iOS 扩展或 macOS 双架构，不使用发布密钥，不上传。
- **publish** 可选填写 `notes`（手动覆盖说明；留空时由 `YunLeFun/ylf/.github/actions/release-notes` 按 `missing-changelog: error` 严格校验并从 `CHANGELOG.md` 提取对应版本与构建号的简体中文说明，拒绝未整理的 `<!-- TODO: ... -->` 草稿、通用 `## 未发布` 或构建号冲突，iOS 自动按 4000 字符安全截断），并提前配置下方环境。发布前先运行 `node ../ylf/.github/actions/release-notes/prepare-release.mjs --platform apple --dry-run --json`（无 `ios-v*` tag 时可传 `--prev-ref`）检视提交，整理简体中文说明后用 `--notes-file` 写入（若已递增 build 可加 `--keep-build`），再核对 main 的提交、版本和隐私清单。普通推送、PR 和标签不会触发正式发布。

### iOS

在 `apps/ios/project.yml` 同步递增主应用、Widgets、Share 的 `CURRENT_PROJECT_VERSION`。在 App Store Connect 核对已处理和正在上传的版本。工作流导出并校验同一份 IPA，检查签名、权限、版本、扩展、隐私清单和测试范围，使用 altool 验证后通过 ASC CLI 上传。

- `audience=internal` 是默认值，生成仅限内部测试的构建。现有内测组自动接收所有可用构建。
- `audience=external` 生成可外测构建，保留内测，并关联现有「云待办外测组」、提交 Beta 审核。Apple 批准后才可从官网的 TestFlight 链接获取。不会提交 App Store 正式审核。

若上传后任务超时，先在 App Store Connect 按版本与构建号查找原构建，核对处理进度、测试组和 Beta 审核状态。已上传成功时，继续处理原构建，避免重复上传。

### macOS

在 `apps/macos/project.yml` 递增构建号。填写尚未使用的 `macos-vX.Y.Z` 标签，例如 `macos-v1.0.3`。GitHub 标签与应用内部构建号独立。工作流使用 Developer ID 签名，检查沙箱、调试权限和双架构，经公证、装订票据和 Gatekeeper 校验后，将通用 DMG 和 SHA-256 校验文件发布到 GitHub Release，保留 Android 的 Latest 标记。已公证的产物同时在 Actions 保留 14 天。

发布后检查 [GitHub Releases](https://github.com/YunLeFun/todo/releases) 的文件和摘要。官网当前使用固定的 macOS 下载链接，需在 `YunLeFun/www.yunle.fun` 的 `app/config/app-landings.ts` 和对应测试中更新 DMG 版本，如有运行时配置则同步更新。若发布步骤失败，先核对已有标签和 Release，优先复用同一运行中已公证的 DMG。

## 首次配置签名凭据

在 [Settings → Environments](https://github.com/YunLeFun/todo/settings/environments) 分别为 `apple-ios` 和 `apple-macos` 设置 **Environment secrets**。这两个环境仅允许 `main` 部署。建议为发布环境增加审核人。测试工作流不需要凭据。不要把证书、私钥或密码提交到仓库、写入工作流输入或粘贴到聊天中。

| Secret | iOS | macOS |
| --- | --- | --- |
| `APPLE_P12_BASE64` | Apple Distribution 证书及配套私钥的 P12 | Developer ID Application 证书及配套私钥的 P12 |
| `APPLE_P12_PASSWORD` | P12 密码 | P12 密码 |
| `ASC_KEY_ID`、`ASC_ISSUER_ID` | 可上传构建并管理 TestFlight 的团队 API 密钥标识和签发者 ID | 可提交公证的团队 API 密钥标识和签发者 ID |
| `ASC_PRIVATE_KEY_BASE64` | 对应的 P8 文件 | 对应的 P8 文件 |
| `APP_PROFILE_BASE64` | `fun.yunle.todo` 的 App Store 描述文件 | 无需 |
| `WIDGETS_PROFILE_BASE64` | `fun.yunle.todo.widgets` 的 App Store 描述文件 | 无需 |
| `SHARE_PROFILE_BASE64` | `fun.yunle.todo.share` 的 App Store 描述文件 | 无需 |

以 `_BASE64` 结尾的值使用原文件的单行 Base64。配置时可直接从本机通过管道写入对应环境，避免输出到终端。例如：

```bash
base64 -i /path/to/app.mobileprovision | tr -d '\n' | gh secret set APP_PROFILE_BASE64 --env apple-ios --repo YunLeFun/todo
```

三个描述文件应与同一团队的分发证书匹配并包含目标需要的 App Group、钥匙串权限。证书更新时同步检查描述文件。签名任务在临时钥匙串中导入证书，结束时清理凭据。

## iOS 云生快速登录验收

首批支持同一台 iPhone 上的云生 → 云待办，限官方服务。两个主应用的签名都要包含同前缀的 `fun.yunle.shared.continuation` 钥匙串组，并核对成品 Info.plist 的 `YunleContinuationGroup` 与签名一致。小组件、分享扩展和自建服务不接入。

1. 先部署认证中心及授权页。登录云生时勾选云待办快速登录，或在云生账号页选择「授权云待办快速登录」补授权。确认云生账号没有改变。
2. 进入云待办访客账号页，点「继续使用」后取消，再点一次并确认。两次均不应弹出网页。核对当前账号和待办归属，重启后验证独立续期。
3. 用新授权分别验证云生退出、账号切换、安全设置撤销授权、超过 24 小时、断网和重复点击。失效时不得自动跳转，选择网页登录后若账号不同应拒绝写入。仅有旧版提示时应明确显示网页登录。

`YunleNativeContinuation` 现由 `YunLeFun/ylf` 的 `YunleAuth` 直接提供，请求组装单元测试位于 SDK 仓库内；宿主仅验证发起授权 URL 的契约。
