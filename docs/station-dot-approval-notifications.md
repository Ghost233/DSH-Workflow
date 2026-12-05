# Station 的 Dot 通知

全局配对的 MCP 入口支持审批、互动和回合结束通知。Dot 分别订阅。审批和互动仍由用户在 DSH 客户端处理。

| 事件 | `data.kind` | 触发条件 |
| --- | --- | --- |
| `dsh.approval.pending` | `approval` | DSH 已记录工具审批请求，且同一会话仍有工具审批等候 |
| `dsh.interaction.pending` | `question` | DSH 客户端正在等待普通问题的答复 |
| `dsh.interaction.pending` | `plan_review` | DSH 客户端正在等待计划审核 |
| `dsh.interaction.pending` | `access_approval` | DSH 客户端正在等待应用访问授权 |

通知附带事件 ID 和时间。审批和互动只发仍在等待的请求，负载包含类型和匿名会话别名。重启后重新观察新请求。

## 回合结束

`dsh.turn.ended` 由 DSH 提交的 `turn/end` 触发。它覆盖已登记工作区中的未归档普通会话，排除子代理和派生历史的合成结束记录。回调只含匿名会话别名、回合引用和结果分类。会话列表的 `notification_alias` 可用于按指定会话筛选。

Dot 收到事件后用 `get_turn_result(turn_ref)` 读取该回合。查询只读，返回当轮有限的助手最终文本和当前运行、排队、待处理状态，不传完整聊天、工具参数或推理。回合引用保留最多 20 分钟，Station 重启后不重放历史。收到回合结束不等于整体任务完成，也不等于需要用户输入。Dot 根据回合结果判断是否提醒，不能判断时明确说明。

安装新版后，先刷新 Dot 的 MCP 工具，确认订阅端列出 `dsh.turn.ended`，再用独立会话观察实际送达。发送端登记不代表接收端已订阅。如果刷新后仍仅显示审批和互动，需让接收端重新登记并开放新事件；不改用定时轮询代替。

## 配对和订阅

新版 MCP 用 `server/discover` 发现 `events` 能力。旧版使用 `initialize`。两版都通过 `events/list` 读取当前可用的事件，再分别用 `events/subscribe` 订阅。旧试点配置继续使用原有的会话查询范围。

默认接收端是 OpenAI 订阅服务的官方 HTTPS 回调。Station 校验域名、公网地址和 TLS。接收端须在 10 秒内回答签名挑战。各类订阅分别加密保存，绑定当前配对和接收端。单个事件来源或订阅记录不可用时，其余事件和只读查询仍可使用。

固定接收端沿用 Station 私有回执目录中的 `station-dot-approval-receiver.json`，权限为 `0600`。文件结构为 `{"url":"<完整 HTTPS 回调地址>","address":"<已核验的公网 IPv4>"}`。订阅密钥和真实回调地址留在本机私有配置中。

## Dot 验收

在独立候选上检查 `events/list`，再用 DSH Dot Pilot 分别订阅各类事件。新增注册项为 `dsh.interaction.pending`，使用上表三个 `kind` 值。分别触发旧工具审批和三种互动，按事件 ID 核对发送与 Dot 收件。每类保留注册、签名挑战、回调状态和收件证据。

## 向指定会话发送提示词

已配对的 Station 可通过 `send_approved_draft` 向指定会话发送经本人确认的文本。使用 `list_unarchived_sessions` 返回的 `session_id`，并为此次请求生成唯一 UUID v4。发送前，应把完整文字、会话和请求 ID 一起交给本人确认。当前确认入口在 **Mac 本机交互终端**：使用随包的 `station-dot-consent-cli.mjs`，依次传入 Station 私有回执目录、会话 ID、请求 UUID 和 UTF-8 草稿文件。本人核对屏幕内容后输入 `APPROVE`；不能以管道代填。确认十分钟内有效，只适用于该请求、该会话和该文本。

发送不会向归档会话、子代理或不属于已登记工作区的会话投递。返回 `inbox_accepted` 只代表 DSH 收件箱接收，不代表已执行或已完成。返回 `delivery_unconfirmed` 时保留原请求 ID 核对，不得新建请求盲重发。Station 不保存草稿原文到回执目录。只读查询和事件订阅不需要这份确认，也不受发送失败影响。

### 单测试会话直发（默认关闭）

隔离入口 `send_scoped_test_prompt` 仅在独立测试配对的本机私有 `station-dot-pairing.json` 显式配置顶层 `directTestSessionId`（真实的测试会话 ID，要求 `observation.globalActiveList: true`）后，由 Web Host 在对应的已认证 MCP 连接上启用。不设该字段时，启动和隧道工具清单不变。不要在现用配对上启用。测试宿主固定唯一测试会话，不接受 RPC 参数指定授权范围，也不签发 Mac 批准文件。普通 Station 启动和现有 `send_approved_draft` 不变。定位目标时沿用已登记、未归档且非子代理检查。

两种入口共用已有的持久回执和 DSH 收件箱。使用唯一请求 UUID；同请求同内容返回已有状态，不重复投递，重启后仍然去重。若结果为 `delivery_unconfirmed`，保留原请求号，不另起请求重试。当前仅在模拟 DSH 收件箱的本机 MCP 测试中验证；不向实际工作区、生产隧道或真实配对自动开放。
