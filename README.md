# 回复轮次恢复 · DSH turn limit recovery

为 DeepSeek Harness 保存任务检查点和完整可见转录，在安全步骤缩短模型输入历史，并在精确轮次错误发生时尝试恢复或交接到一个新会话。Host 插件，无第三方运行依赖，无需调用辅助模型。

**插件不会修改模型服务端的硬上限，也不会清零当前 DSH 会话的累计 turns/steps。** 警告阈值只是本插件的提前提醒，不是服务端计数设置。

## 安装

当前兼容声明及验证环境为 **DSH 0.2.2-rc.5**。其他版本的公开 Session、Agent 和 SessionController API 可能不同，尚未验证。

1. 下载本仓库，或使用 `git clone <本仓库的 GitHub HTTPS 地址>`。
2. 在 DSH 的 **Plugins → Add plugin** 中选择项目目录；也可使用正式 `plugin_manager` 工具，`action: install_bundle`，`target` 为项目目录的绝对路径。
3. 确认“回复轮次恢复”已启用，并在新会话中确认可用工具 `turn_limit_checkpoint` 和 `turn_limit_continue`。检查安装回执中的生效状态与警告；如提示重启，按回执操作。

本地目录安装会引用该目录，请保留完整项目。插件无需构建，不要手工修改 DSH 的 ASAR 或 profile 配置。修改源代码后，通过 Plugin Manager 重新加载；若当前运行时仍缓存旧模块，重启 DSH 后验证。

## 保存检查点

让代理调用 `turn_limit_checkpoint`，提交以下七个字段。数组可为空；数组中的字符串不得为空。

```json
{
  "goal": "当前仍获授权的任务目标",
  "userRequirements": ["用户要求与限制"],
  "keyConclusions": ["关键结论与决定依据"],
  "completed": ["已完成工作和结果"],
  "pending": ["待完成工作"],
  "files": ["重要文件路径及用途"],
  "verification": ["验证命令、结果与未验证范围"],
  "compress": true
}
```

工具先保存结构摘要、JSON 转录和 Markdown 转录。`compress: true` 请求在下一次安全 pre-step 提前替换历史；省略该字段时按阈值判断。保存工具执行期间不会替换历史。

替换前会检查检查点是否仍对应当前历史、工具调用是否全部结束、是否存在新用户输入或并发修改。替换通过公开 Session surface API 完成，保留 system/developer 消息及动态更新；跨越这些边界的工具调用会阻止替换。只有 assistant 条目确实下降且 replaceGeneration 增长，才报告成功。

## 配置

```yaml
enabled: true
thresholdAssistantMessages: 80
directory: .dsh/turn-limit-recovery
```

`thresholdAssistantMessages` 接受 1–99 的整数。默认在 80 条可见 assistant 或估算回复条目时提醒保存检查点；估算对每条 assistant 至少计 1，并额外计入可见 tool-call/reasoning 块，只作预警，不等于提供商内部计数。一次回复含多个工具调用时可能更早触顶。

`directory` 必须为工作目录内的相对路径。以上仅为本插件配置。

## 精确错误恢复

仅匹配完整 `session_turn_limit_exceeded` code/token，普通 HTTP 400 不触发。

- 有最新有效检查点：先实际替换模型历史，同一 turn/step 最多重试一次。
- 无法替换：保存当前完整可见转录与交接文件，通过公开 `sessionController.create/prompt` 创建并排队一个后继会话，继承 cwd、preset，并在公开 Agent 可用时继承 provider/model/reasoningEffort。源会话保留原始错误。
- 子代理只保存档案，不自动创建会话。每条恢复链最多一个后继；未知创建或发送结果不自动重发。

后继会话收到的交接要求先核对目标、用户要求、结论、已完成工作、待办、文件和验证，并检查原有子代理产物，避免重复执行。

## 手动接续

在明确要求新会话继续任务时，可调用 `turn_limit_continue`。提交与检查点相同的七个字段，**不传 `compress`**。工具不依赖旧检查点，也不要求先制造服务端错误；它保存新摘要、转录及交接，再创建和排队一个后继会话。原会话及其历史保留。

`queued: true` 只表示已排队，`completed: false` 表示插件尚未验证目标会话完成工作。请通过目标实际回复或指定验收文件判断接续结果。回执提供 `sessionId`、`statePath`、`transcript`、`handoff`、`summary`；`modelInherited` 表示是否选择了继承的模型路由。

手动接续与自动错误回退共用持久化 `successor-claim.json`。重复调用返回已有状态；取消发生在 create 返回之后，仍记录新 ID，但不再发送 prompt。继承的恢复链不会递归接续，插件不停止或重启现有子代理。

无法自动接续时，可新建会话，发送以下内容，并填入实际交接路径：

```text
继续已授权任务。先读取 <handoff 文件绝对路径> 和其中记录的 transcript，核对任务目标、用户要求、关键结论、已完成工作、待办、文件与验证，然后继续未完成工作。先检查原会话子代理的状态和产物，避免重复执行。
```

## 转录与隐私

运行档案默认保存在当前工作目录的 `.dsh/turn-limit-recovery/<session-id>/`，不上传到任何服务。转录移除 reasoning/thinking 块及 provider replayState，**不会自动脱敏用户文字、工具参数或工具结果中的密钥和个人信息**。请将整个运行档案目录排除在版本控制和公开分享之外。

“完整可见转录”仅指保存时 Session 可见的历史；此前被其他插件压缩掉的内容不会凭空恢复。DSH 原追加日志仍保留，历史替换也不改变累计 turns/steps。

## 开发与验证

使用 Node.js 22 或更新版本，在项目根目录运行：

```sh
node --test test/*.test.js
```

如已安装 npm，也可运行 `npm test`，打包前用 `npm pack --dry-run` 检查分发文件。无需安装依赖。`private: true` 防止误发布到 npm，不影响本地安装或公开 GitHub 仓库。

仓库包含 29 项单元测试，覆盖检查点字段、替换边界、并发修改、取消、精确错误、最多一次重试、未知结果不重发、后继去重、路由继承和资源清理。测试使用 Session/Host fixtures；模拟端点的计数规则不代表真实提供商规则。

开发环境曾另行完成真实 Session/Host loader 集成验证及新会话接续验收；这些依赖安装环境的外部脚本、会话日志和私人转录未收入本仓库。真实适配器的 105 组工具历史曾返回 HTTP 200，未复现精确上限错误，因此**同一 Session 真实触顶后的自动恢复尚未完成现场验证**。不承诺压缩或新会话能解除账号级或服务端硬限制。

图标为项目原创 SVG。插件后端安装与运行曾验证；本仓库不宣称所有 DSH 版本或界面渲染均已验证。
