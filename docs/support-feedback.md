# 云待办问题反馈

iOS 在账号与同步页、macOS 在设置的关于页使用原生访客表单。工单不绑定当前云待办账号，请保存私密链接。Web、Android、Windows 的关于入口打开预选 todo 的私密反馈页。网页链接仅含产品和来源，不收集本地诊断。

Apple 主应用复用 apps/apple/YunleFeedback。仅在用户开启开关后冻结最近 15 分钟内的反馈页打开事件、版本和当前会话最多 4 个失败请求编号及 HTTP 状态。不会附带任务、UID、会话标识或正文。首次提交后可单独补传失败附件，关闭页面后不自动重传。服务端 /v1 生成 X-Request-Id 并仅对失败输出结构化摘要。没有 AI 后台调用。

共享源码在相邻 apps.yunle.fun/apps/ios/SupportKit。运行 python3 scripts/sync-feedback-kit.py 同步后审查差异和上游删除的文件，再跑 pnpm ios:test 和 pnpm macos:test。独立构建不需要相邻仓库。发布前先上线 Support 的 todo 注册、工单诊断迁移及清理任务，再部署 API 和各客户端。用合成失败验证 CLS 采集和权限，见 support/docs/ticket-automation.md。

## iOS 自动发送异常摘要

此开关位于反馈页，默认关闭，可独立于工单启用或撤回。开启后会发送系统 MetricKit 交付的崩溃和卡顿类别，以及 15 分钟内重复 3 次的同步失败摘要。同步成功、切换会话或撤回时重置计数。包含产品代号 todo、异常类别、版本、构建号和随机事件号。系统崩溃、卡顿可附构建 UUID 与至多三个主程序代码偏移。没有任务内容、账号、设备编号、异常文本或完整调用栈。使用独立无 Cookie 的 API 通道，按类别每小时至多一次，滚动 24 小时上限 8 次，最多 8 条待发摘要，24 小时内有效，最多补传三次。关闭清空队列。CLS 保留 14 天，按产品告警，不调用 AI。iOS 发行前核对真机回调、隐私政策和商店数据披露。macOS 仍仅支持手动反馈。

iOS 本地归档后按 UUID 保留主程序 dSYM。发布工作流只上传使用 symbols-recipient.pem 加密的 DWARF 文件，保留 90 天。维护者从可信发布运行下载并解压 artifact，进入 apps.yunle.fun 仓库运行 python3 apps/ios/SupportKit/Tools/incidents.py --import-ci 文件路径。私钥只保存在受信任的维护设备上，轮换时保留旧钥直到旧文件已导入。
