// 消息网关抽象：出站通知 + 入站命令，统一接口供 daemon 装载
export interface GatewayMessage {
  /** 纯文本正文 */
  text: string
  /** 附加文件绝对路径（可选，Telegram 会作为文档发送） */
  attachments?: string[]
  /** 结构化元数据（任务 id / 状态 / kind 等） */
  meta?: Record<string, unknown>
}

export interface InboundMessage {
  /** 平台原始消息 id（去重用） */
  id: string
  /** 发送者标识 */
  from: string
  /** 消息文本 */
  text: string
  /** 回复回调：把处理结果发回该会话 */
  reply: (text: string) => Promise<void>
}

export interface MessageGateway {
  readonly name: string
  /** 出站发送 */
  send(msg: GatewayMessage): Promise<boolean>
  /** 入站订阅（不支持入站的网关可不实现） */
  onMessage?(cb: (m: InboundMessage) => Promise<void>): void
  /** 启动/停止长轮询（Telegram 用） */
  start?(): void
  stop?(): void
}
