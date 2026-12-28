# `@yunlefun/todo` (`ylf-todo`)

云待办共享项目清单 CLI 与 TypeScript SDK，用于将本地项目仓库与 AI 编程 Agent（Codex / Claude Code / Antigravity 等）和云待办共享清单（如 `#saier`）衔接起来。

- **零运行时依赖**（基于 Node `>=24.15.0` 内置 API）
- **复用现有 OAuth 2.0 + S256 PKCE**（默认 `todo-cli` 客户端 + 固定回环回调 `http://127.0.0.1:43821/oauth/callback`）
- **macOS Keychain 安全存储**（通过 `security -i` stdin 写入，凭据绝不进入进程 argv）
- **跨进程锁保护 refresh_token 轮换**（避免多 Agent 并发刷新触发令牌家族吊销）
- **随包附带 AI Skill**（`ylf-todo skill --install`）

## 安装

```bash
pnpm add -g @yunlefun/todo
# 或: npm install -g @yunlefun/todo
# 或临时运行: npx @yunlefun/todo --help
```

## 快速开始

```bash
# 1. 登录云待办（浏览器确认授权）
ylf-todo login

# 2. 查看可访问的共享清单与个人清单（含收件箱）
ylf-todo lists
ylf-todo lists --shared
ylf-todo lists --personal

# 3. 创建 / 管理 / 分享清单
ylf-todo list create "个人灵感"
ylf-todo list create "合作项目" --shared
ylf-todo list rename <listId> "新名称"
ylf-todo list delete <listId>
# 将个人清单按白名单投影复制为共享清单（始终保留原个人清单，不自动签发邀请）：
ylf-todo list share <personalListId> --preview
ylf-todo list share <personalListId>
# 显式管理共享清单邀请链接（签发不自动重试）：
ylf-todo invite list [sharedListId]
ylf-todo invite create [sharedListId] --expires-hours 168 --max-uses 20
ylf-todo invite revoke [sharedListId] <inviteId>

# 4. 在项目根目录建立本机绑定（不修改仓库文件）
#    默认会检测并记录规范化后的 Git origin remote（如 github.com/yunyoujun/saier），
#    以便同一账号在 git worktree 或其他克隆目录中自动匹配；不想记录可加 --no-git-remote
cd /path/to/saier
ylf-todo bind <sharedListId> --tag saier
# ylf-todo bind <sharedListId> --tag saier --no-git-remote
# 也可以绑定个人清单或个人收件箱（不支持 --repo）：
# ylf-todo bind <personalListId> --personal
# ylf-todo bind --inbox

# 5. 安装通用 AI Skill（默认安装到 ~/.agents/skills/ylf-todo/SKILL.md）
ylf-todo skill --install

# 6. 日常使用（默认作用于当前绑定；也可临时传 --personal / --inbox / --list <id>）
ylf-todo bindings --json
ylf-todo brief --limit 10 --json
ylf-todo tasks
ylf-todo tasks --all-scopes --compact --sort updated --limit 20 --json
ylf-todo tasks --personal --my-day --compact
ylf-todo search "水印" --compact --json
ylf-todo show <id>   # 未绑定目录时自动跨个人+共享定位
ylf-todo attachments <taskId> [--download] [--out <dir>] [--force]  # 个人待办附件只读查看与下载
ylf-todo tasks --personal
ylf-todo tasks --inbox
ylf-todo add "买牛奶" --inbox --my-day
ylf-todo add "复杂需求" --personal --note-file ./spec.md
ylf-todo move <id> --to <personalListIdOrPrefix>   # 或 --to-inbox（仅个人待办）
ylf-todo update <id> --personal --title "吃伊曲康唑胶囊" --due 2027-01-14 --remind 2027-01-14T12:30 --remind 2027-01-14T18:30 --repeat monthly:14 --step "第 1 天" --step "第 2 天"   # --remind 可重复，最多 5 个提醒
ylf-todo update <id> --personal --my-day
ylf-todo update <id> --personal --move-to inbox
ylf-todo start <id>
ylf-todo wait <id> --note-append "已实现水印插件导出，请试用确认" --link https://... --step-check all
ylf-todo wait <id> --note-append-file -   # 从 stdin 安全追加多行验收说明
ylf-todo done <id> --link https://github.com/YunYouJun/saier/pull/123   # 个人重复待办会自动生成下一期
ylf-todo update <id> --my-day --step-add "补测试" --step-check 1,2
ylf-todo step <id> check 1 2 3   # 或 step <id> check all（remove 不支持 all）
ylf-todo delete <id>   # 别名: rm；共享待办受服务端 canDelete 权限校验
ylf-todo watch --json  # 订阅 /v1/todos/events SSE 实时变更事件流（可加 --once）
```

## 环境变量

- `YLF_TODO_AUTH_ORIGIN`：覆盖认证服务（默认 `https://auth.yunle.fun`）
- `YLF_TODO_API_ORIGIN`：覆盖同步 API（默认 `https://todo-api.yunle.fun`）
- `YLF_TODO_CLIENT_ID`：覆盖 OAuth2 Client ID（默认 `todo-cli`）
- `YLF_TODO_REDIRECT_URI`：覆盖回环回调地址（默认 `http://127.0.0.1:43821/oauth/callback`）
- `YLF_TODO_TOKEN_STORE`：`auto`（默认，macOS 使用 Keychain）| `keychain` | `file`
- `YLF_TODO_CONFIG_DIR`：覆盖配置目录（默认 `~/.config/ylf-todo`）

## 发布与 OIDC Trusted Publishing

`@yunlefun/todo` 通过 [`.github/workflows/release-cli.yml`](../../.github/workflows/release-cli.yml) 使用 **npm Trusted Publishing（OIDC，免长期 token）** 自动附带 provenance 发布：

1. **首次新包引导发布（仅执行一次，需 WebAuthn/2FA）**：

   ```bash
   npm login
   TMP=$(mktemp -d)
   pnpm -C packages/cli pack --out "$TMP/package.tgz"
   npm publish "$TMP/package.tgz" --access public
   rm -rf "$TMP"
   npm trust github @yunlefun/todo --repo YunLeFun/todo --file release-cli.yml --allow-publish
   npm trust list @yunlefun/todo
   ```

   或在 npmjs.com 包页 **Settings → Trusted Publisher → GitHub Actions** 中填写 Organization `YunLeFun`、Repository `todo`、Workflow `release-cli.yml`、Environment 留空。

2. **后续发版**：更新 `packages/cli/package.json` 的 `version` 并合入 `main` 后，推送 `cli-v<version>` 或 `@yunlefun/todo@<version>` tag（或手动触发 `release-cli.yml`）。
