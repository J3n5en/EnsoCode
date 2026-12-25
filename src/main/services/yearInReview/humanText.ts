import { TRANSCRIPT_LABELS } from '@shared/bots/transcript';
import { FORK_PREFIX_ENTRY } from '../../../agent/forkPrefix';

/** 开头的注入块剥掉之后才截断，避免超长粘贴拖慢正则 */
const MAX_INSPECT_CHARS = 20_000;

/** 首条用户消息以这些开头：整个会话是父代理、群聊或例行任务发起的，里面的 user 消息都不是用户打的 */
const DELEGATED_OPENING =
  /^<(?:role|conversation|routine|delegation-[a-z]+|group-(?:info|state|context|message)|message-from-main-agent)[\s>]/;

/** 宿主注入块的标签都带连字符（agent-notification、session-updates、secretary-* …） */
const HOST_BLOCK = /<([a-z]+(?:-[a-z]+)+)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/g;
const LEADING_TAG =
  /^<(role|routine|skill|quote|conversation|unattended|[a-z]+(?:-[a-z]+)+)(?:\s[^<>]*)?>/;
const UNCLOSED_HOST_BLOCK = /^<[a-z]+(?:-[a-z]+)+[\s>]/;

/** 渠道转发、宿主提示，以及粘贴进来的聊天记录（别人说的话） */
const NOT_TYPED_BY_USER =
  /^(?:\[来自 |\[Telegram |\[Request interrupted|\[Your previous response|\[?\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2})/;
const ATTACHMENT_REF =
  /\[Referenced past chat ".*?" — transcript file: .*?\]|\[Image: [^\]]*\]|\[(?:Image|图片) ?#?\d+\](?: \/[^\n]*)?/g;

export function isDelegatedOpening(firstUserText: string): boolean {
  return DELEGATED_OPENING.test(firstUserText.trimStart());
}

/** 会话 jsonl 的这一行说明它是从父会话分叉出的子代理，前面的消息都是父会话的副本 */
export function isForkedSubagentEntry(entry: Record<string, unknown>): boolean {
  return entry.type === 'custom' && entry.customType === FORK_PREFIX_ENTRY;
}

/** 技能全文、引用可以很长：整块找到结尾再剥，先截断会剩半截被当成用户的话 */
function withoutLeadingBlocks(raw: string): string {
  let text = raw.trimStart();
  for (let tag = LEADING_TAG.exec(text); tag; tag = LEADING_TAG.exec(text)) {
    const close = `</${tag[1]}>`;
    const end = text.indexOf(close);
    if (end < 0) break;
    text = text.slice(end + close.length).trimStart();
  }
  return text;
}

/** 取出 user 消息里用户自己打的字；整条都不是用户写的返回空串 */
export function humanTextOf(raw: string): string {
  const text = withoutLeadingBlocks(raw)
    .slice(0, MAX_INSPECT_CHARS)
    .replace(HOST_BLOCK, ' ')
    .trim();
  if (UNCLOSED_HOST_BLOCK.test(text) || NOT_TYPED_BY_USER.test(text)) return '';
  return text.replace(ATTACHMENT_REF, ' ').trim();
}

/** 群聊按成员各开一个会话，用户在群里说的话以 group-message 块转给每个成员 */
const GROUP_HUMAN_MESSAGE = new RegExp(
  `<group-message(?=[^>]*\\srole="${TRANSCRIPT_LABELS.humanRole}")[^>]*\\sseq="(\\d+)"[^>]*>([\\s\\S]*?)</group-message>`,
  'g'
);
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

export interface HumanMessage {
  text: string;
  /** 群消息序号：同一条会出现在多个成员的会话里，靠它去重 */
  groupSeq?: string;
}

/** 一条 user 消息里用户自己说的话；delegated 会话里只有转来的群消息算数 */
export function humanMessagesOf(raw: string, delegated: boolean): HumanMessage[] {
  if (!delegated) {
    const text = humanTextOf(raw);
    return text ? [{ text }] : [];
  }
  return [...raw.matchAll(GROUP_HUMAN_MESSAGE)].flatMap(([, groupSeq, body]) => {
    const decoded = body.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ENTITIES[entity]);
    const text = humanTextOf(decoded);
    return text ? [{ text, groupSeq }] : [];
  });
}
