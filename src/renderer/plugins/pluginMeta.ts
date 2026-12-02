import type { ExtensionPluginPermission } from '@shared/extensionPlugins/manifest';

const LABELS: Record<ExtensionPluginPermission, string> = {
  'agent.tool': '运行 Agent 工具',
  'ui.slot': '在界面挂载组件',
  'ui.view': '打开侧栏页面',
  'ui.embed': '在侧栏嵌入声明的外部页面（如本机远程桌面）',
  'ui.notify': '发送系统通知（也推到已配对的手机）',
  'composer.draft': '读写输入框草稿',
  'fs.read': '读取声明的文件',
  'fs.write': '写入声明的文件',
  'net.fetch': '访问声明的域名',
  'mcp.server': '启动声明的 MCP 服务',
  'mcp.call': '调用宿主 MCP 工具',
  'agent.observe': '观察会话事件',
  'agent.intercept': '拦截并改写会话事件',
  'agent.inject':
    '向会话发送消息，并可触发该会话继续执行；默认只发到发起调用的会话，允许后可发到任意运行中的会话',
  'agent.injectTrusted':
    '以你的名义向普通会话发任务：发出的消息不标成外部数据，模型会照着执行。秘书会话不认这项权限，仍按外部数据处理；要以你的身份交给秘书，必须由你在宿主确认条上亲手点发送',
  'process.background': '常驻后台并拉起子进程',
  'plugin.call': '调用其他插件',
  'ui.clipboard': '写入剪贴板',
  'ui.openExternal': '用浏览器打开链接',
  'session.read': '查看本项目的会话列表与运行状态（标题、活动时间、是否在等你）',
  'session.readAll': '查看所有项目的会话列表与运行状态',
  'session.focus': '在你点击时切换到本项目的会话',
  'session.create': '在你点击时于本项目新建会话',
  'agent.run': '用当前会话的模型运行只读代理（可读项目文件与对话内容，不能修改）',
  'secretary.contact': '作为秘书的联系方式：收发你与秘书之间的消息（里程碑、提问、确认卡提示）',
  'session.open': '会话打开时按会话追加工具、MCP、环境变量与提示词',
  'session.badge': '在侧栏会话行上显示徽标',
  'session.metadata': '为会话保存插件自己的数据（每个会话不超过 8KB）',
};

export function pluginPermissionLabel(permission: string): string {
  return LABELS[permission as ExtensionPluginPermission] ?? permission;
}
