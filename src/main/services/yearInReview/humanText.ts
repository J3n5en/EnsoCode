import { TRANSCRIPT_LABELS } from '@shared/bots/transcript';
import { splitUnattendedPrefix } from '@shared/unattendedNote';

/** 注入块都在开头，超出部分不影响判断；也避免超长粘贴拖慢正则 */
const MAX_INSPECT_CHARS = 20_000;

/** 首条用户消息以这些开头：整个会话是父代理、群聊或例行任务发起的，里面的 user 消息都不是用户打的 */
const DELEGATED_OPENING =
  /^<(?:role|conversation|routine|delegation-[a-z]+|group-(?:info|state|context|message)|message-from-main-agent)[\s>]/;

/** 宿主注入块的标签都带连字符（agent-notification、session-updates、secretary-* …） */
const HOST_BLOCK = /<([a-z]+(?:-[a-z]+)+)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/g;
const LEADING_BLOCK =
  /^<(role|routine|skill|quote|conversation|unattended)(?:\s[^<>]*)?>[\s\S]*?<\/\1>\s*/;
const UNCLOSED_HOST_BLOCK = /^<[a-z]+(?:-[a-z]+)+[\s>]/;

/** 渠道转发、宿主提示，以及粘贴进来的聊天记录（别人说的话） */
const NOT_TYPED_BY_USER =
  /^(?:\[来自 |\[Telegram |\[Request interrupted|\[Your previous response|\[?\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2})/;
const ATTACHMENT_REF =
  /\[Referenced past chat ".*?" — transcript file: .*?\]|\[Image: [^\]]*\]|\[(?:Image|图片) ?#?\d+\](?: \/[^\n]*)?/g;

export function isDelegatedOpening(firstUserText: string): boolean {
  return DELEGATED_OPENING.test(firstUserText.trimStart());
}

/** 取出 user 消息里用户自己打的字；整条都不是用户写的返回空串 */
export function humanTextOf(raw: string): string {
  let text = splitUnattendedPrefix(raw.slice(0, MAX_INSPECT_CHARS).trim())
    .rest.replace(HOST_BLOCK, ' ')
    .trim();
  for (let next = text.replace(LEADING_BLOCK, ''); next !== text; ) {
    text = next;
    next = text.replace(LEADING_BLOCK, '');
  }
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
