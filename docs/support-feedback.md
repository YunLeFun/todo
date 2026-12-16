# 云待办问题反馈

iOS 在账号与同步页、macOS 在设置的关于页使用原生访客表单。工单不绑定当前云待办账号，请保存私密链接。Web、Android、Windows 的关于入口打开预选 todo 的私密反馈页。网页链接仅含产品和来源，不收集本地诊断。

Apple 主应用复用 apps/apple/YunleFeedback。仅在用户开启开关后冻结最近 15 分钟内的反馈页打开事件、版本和当前会话最多 4 个失败请求编号及 HTTP 状态。不会附带任务、UID、会话标识或正文。首次提交后可单独补传失败附件，关闭页面后不自动重传。服务端 /v1 生成 X-Request-Id 并仅对失败输出结构化摘要。没有 AI 后台调用。

共享源码在相邻 apps.yunle.fun/apps/ios/SupportKit。运行 python3 scripts/sync-feedback-kit.py 同步后审查差异和上游删除的文件，再跑 pnpm ios:test 和 pnpm macos:test。独立构建不需要相邻仓库。发布前先上线 Support 的 todo 注册、工单诊断迁移及清理任务，再部署 API 和各客户端。用合成失败验证 CLS 采集和权限，见 support/docs/ticket-automation.md。
