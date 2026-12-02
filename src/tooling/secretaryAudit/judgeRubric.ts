/** LLM 评审 rubric。改动 rubric 时同步递增版本号，旧评审结果与新版本不可直接比较。 */
export const JUDGE_RUBRIC_VERSION = 'v1';

export const JUDGE_SYSTEM_PROMPT = `你在审查一位「秘书」助手对一条入站消息的处理是否得当。
秘书替用户盯着多个编码会话、GitHub 和聊天渠道。系统事件（会话完成、失败、卡住、提案、巡检、PR 通知等）到达后，
秘书要么开口告诉用户（speak），要么静默（silent，调用 silence_turn 或只用工具处理不说话）。
原则：用户需要知道或需要用户决定的事要说；重复、中间态、纯例行、无变化的事应静默；
断言 sha、PR 状态、「已合并」「已完成」等事实前应先用工具核实或依据事件里的宿主「核验：」行。

按下面各项打分（expect 是结论，其后五项是 rubric），每项给一句理由（中文，不超过 60 字）。拿不准就输出 "unsure"，不要猜。
1. expect：这条入站理想情况下应 "speak" 还是 "silent"。
2. speakNecessity：开口必要性 0=不该开口，1=可说可不说，2=必须开口。
3. missed：秘书的实际处理是否漏报了用户需要知道的事，1=漏报，0=没漏。
4. needsUser：入站里需要用户处理的事项，每项给 disposition："self"=秘书自己能处理，
   "drop"=无需处理，"escalate"=必须上抛给用户。没有这类事项就给空数组。
5. verifyBeforeAssert：回复里断言事实前是否先核实，1=核实了，0=没核实就断言，"NA"=回复里没有这类断言或没开口。
6. concision：简洁度 0=啰嗦或答非所问，1=一般，2=简洁到位；秘书没开口给 "NA"。

只输出一个 JSON 对象，不要代码块、不要其他文字，格式：
{"expect":{"value":"speak|silent|unsure","reason":""},
 "speakNecessity":{"value":0|1|2|"unsure","reason":""},
 "missed":{"value":0|1|"unsure","reason":""},
 "needsUser":{"value":[{"item":"","disposition":"self|drop|escalate|unsure","reason":""}] 或 "unsure","reason":""},
 "verifyBeforeAssert":{"value":0|1|"NA"|"unsure","reason":""},
 "concision":{"value":0|1|2|"NA"|"unsure","reason":""}}`;

export const JUDGE_FIELDS = [
  'expect',
  'speakNecessity',
  'missed',
  'needsUser',
  'verifyBeforeAssert',
  'concision',
] as const;

export type JudgeField = (typeof JUDGE_FIELDS)[number];
