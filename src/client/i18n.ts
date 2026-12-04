import type { BilledCategory, ContextCategory } from '../shared/types.ts';

export type Locale = 'zh';

const DICT = {
  'cat.system': '系统底座与工具',
  'cat.checkpoint': '压缩摘要',
  'cat.user': '用户消息',
  'cat.inject': '系统注入',
  'cat.skill': 'Skill 加载',
  'cat.assistant': '模型回复',
  'cat.tool': '工具结果',
  'cat.free': '剩余窗口',

  'ring.system': '系统与工具底座',
  'ring.checkpoint': '压缩摘要',
  'ring.user': '用户消息',
  'ring.inject': '系统注入',
  'ring.skill': 'Skill 注入',
  'ring.toolCalls': '工具调用与结果',
  'ring.thinking': '推理思考',
  'ring.answers': '文本回复',

  'timing.llm': '模型推理与生成',
  'timing.tools': '工具执行 (并行并集)',
  'timing.other': '调度开销',

  'tokens.sources': 'Token 来源分布',
  'tokens.billing': '计费构成',
  'tokens.billed': '累计计费',

  'time.title': '耗时统计',
  'time.active': '活跃耗时',

  'fleet.title': '多智能体协作脉搏',
  'fleet.empty': '当前会话暂未启动 Subagent 或 Native Swarm',
  'fleet.openConv': '打开会话',
  'fleet.inspectHere': '查看上下文',

  'insights.title': '跨会话上下文洞察',
  'insights.today': '今日',
  'insights.7d': '近 7 天',
  'insights.30d': '近 30 天',
  'insights.all': '全部',
  'insights.sessions': '会话数',
  'insights.billed': '累计计费 Tokens',
  'insights.cacheHit': '平均 Cache 命中',
  'insights.toolCalls': '工具调用',
  'insights.activeTime': '累计活跃耗时',
  'insights.compactions': '上下文压缩',
  'insights.projects': '工作区 / 项目',
  'insights.skills': 'Skill 加载排行',
  'insights.tools': '工具调用排行',
  'insights.commands': '命令程序排行',
  'insights.sessionList': '会话列表',
  'insights.searchPlaceholder': '搜索会话标题或首条提问…',
  'insights.sortRecent': '最近更新',
  'insights.sortTokens': '消耗最高',
  'insights.sortContext': '当前上下文',
  'insights.allSessions': '全部状态',
  'insights.activeOnly': '活跃会话',
  'insights.archivedOnly': '已归档',
} as const;

export type I18nKey = keyof typeof DICT;

export function makeT(_locale: Locale) {
  return (key: I18nKey): string => DICT[key] || key;
}

export function catLabelOf(locale: Locale, cat: ContextCategory | 'free'): string {
  return makeT(locale)(`cat.${cat}` as I18nKey);
}

export function ringLabelOf(locale: Locale, key: BilledCategory): string {
  return makeT(locale)(`ring.${key}` as I18nKey);
}
