import { useDroppable } from '@dnd-kit/core';
import { unbindImages } from '@shared/browser/designMode';
import type { DefaultModelRef } from '@shared/defaultModel';
import {
  PASTED_TEXT_FILE_NAME,
  type PastedTextFileResult,
  pastedTextFileContent,
} from '@shared/pastedText';
import { scanUserInput } from '@shared/privacyMask/preview';
import { filterSlashSubcommands, slashSubcommandQuery } from '@shared/slashSubcommands';
import type { AttachedImage, SlashCommand } from '@shared/types/agent';
import type {
  AgentTypeMentionCandidate,
  ChatMentionCandidate,
  MentionCandidate,
  UiElementMentionCandidate,
} from '@shared/types/mentions';
import { ArrowUp, CircleStop, ImagePlus, Shield, ShieldX, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { addToast } from '@/components/ui/toast';
import {
  flattenMentionRoot,
  type MentionFolderId,
  useMentionSearch,
} from '@/hooks/useMentionSearch';
import { useIsMobile } from '@/hooks/useViewport';
import { useI18n } from '@/i18n';
import { composerDraftLostOnRestart, composerDrafts as drafts } from '@/lib/composerDrafts';
import { effectiveKeybindings, eventToBinding, formatBinding } from '@/lib/keybindings';
import { setUnsentDraft } from '@/lib/unsentDraft';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { pluginCommandFor, runPluginCommand } from '../../plugins/commands';
import { registerDraftTarget, takePendingDraft } from '../../plugins/draftBridge';
import { ComposerPluginSlotsContext, PluginComposerSlots } from '../../plugins/slots';
import { PluginStatusItems } from '../../plugins/statusItems';
import {
  type PluginCandidate,
  pickPluginCandidate,
  usePluginTriggerCandidates,
} from '../../plugins/triggers';
import { ComposerCommandList } from './ComposerCommandList';
import { ComposerGhostOverlay, ComposerIntentBar } from './ComposerGhostOverlay';
import {
  registerComposerFocus,
  registerComposerIngestFiles,
  registerComposerInsert,
  registerComposerInsertImage,
  registerComposerInsertPaths,
  registerComposerInsertQuote,
  registerComposerInsertText,
  registerComposerInsertUiElement,
  registerComposerSubmitPayload,
} from './composerMentionBridge';
import { COMPOSER_DROP_ID } from './dragDrop';
import { applyInjectedDraft } from './injectedDraft';
import { canDismissGhost, type ExtractedIntentTurns } from './intentPredictionState';
import { MentionEditor, type MentionEditorHandle, type MentionEditorState } from './MentionEditor';
import { MentionPicker } from './MentionPicker';
import { requestOpenChatModelPicker } from './ModelPicker';
import type { ComposerPayload, MentionSegment } from './mentionComposer';
import { createEditorPayload, mentionPopupLayout, resolvePopupKeyAction } from './mentionComposer';
import { type HistoryCursor, nextHistoryCursor } from './sentHistory';
import { filterComposerCommands, type SlashCompletion } from './skillCompletion';
import { extractPastedSkills, pickSlashChip } from './slashChain';
import { useIntentPrediction } from './useIntentPrediction';

const NO_PLUGIN_PRESETS: readonly string[] = [];

/** 审批卡片刚弹出后的防误触保护窗口：避免正在按回车发送上一条消息时误拒新审批 */
export const APPROVAL_REDIRECT_GUARD_MS = 1500;

/** 缩略图只列无 id 的附件，下标对不上完整列表；按对象身份删，带 id 的元素截图不受影响 */
export function removeComposerImage(
  images: AttachedImage[],
  image: AttachedImage
): AttachedImage[] {
  return images.filter((item) => item !== image);
}

interface ComposerProps {
  /** @ 文件搜索按这个会话的工作区搜（Main 推导根目录） */
  mentionConversationId?: string;
  commands: SlashCommand[];
  onPersistent?: () => void;
  running: boolean;
  busy: boolean;
  focusKey?: string;
  /** 当前会话生效的插件预设，按叠加顺序。侧栏和远程会话不传，挂点收到 null */
  pluginPresetIds?: readonly string[];
  /** 挂载/切会话时是否自动聚焦。移动端/远程桌面（PWA）默认 false，否则一进会话就弹出键盘挡住内容 */
  autoFocus?: boolean;
  /**
   * Enter 是否发送（默认 true，桌面习惯）。移动端置 false：软键盘的「换行」
   * 也是 Enter keydown，默认行为会把换行变成误发送；此时只能点发送按钮。
   * 远程桌面（完整版）在触屏上默认 false，接实体键盘的电脑浏览器仍 Enter 发送。
   */
  enterToSend?: boolean;
  /** 底部工具行左侧插槽（模型选择器等） */
  toolbar?: React.ReactNode;
  /**
   * 主会话工具行自己渲染「添加图片」时关掉内置按钮。
   * 旁路输入框和子会话不传，仍用内置按钮。
   */
  hideBuiltinImageButton?: boolean;
  locked?: boolean;
  /** 有待审批：默认发送会重定向（拒绝当前审批并带入新指令），同时提供「审批后排队」次操作 */
  awaitingApproval?: boolean;
  /** 可选审批卡片标识：同一会话内切换到新审批卡时重新激活 1.5s 防误触保护 */
  approvalPromptKey?: string;
  /** 待审批期间按默认模式提交（重定向审批）；未传时回退到 onSend */
  onRedirectApproval?: (payload: ComposerPayload) => boolean | undefined;
  /** 待审批期间点击「审批后排队」次操作提交；未传时回退到 onSend */
  onQueueAfterApproval?: (payload: ComposerPayload) => boolean | undefined;
  injectedDraft?: string;
  injectedImages?: AttachedImage[];
  injectedDraftAppend?: boolean;
  onDraftConsumed?: () => void;
  /** @ 弹窗的过去会话候选（宿主从 sessions store 算好传入，保持本组件与 store 解耦） */
  chatCandidates?: ChatMentionCandidate[];
  /** 浏览不自动 spawn：用户开始打字/聚焦输入框时再拉 worker */
  onActivate?: () => void;
  onSend: (payload: ComposerPayload) => boolean | undefined;
  onAbort: () => void;
  /** 排队消息数；运行中且输入为空时，发送快捷键改为 steer 队首一条 */
  queuedCount?: number;
  onSteerQueued?: () => void;
  /**
   * 侧栏旁路等第二输入框：不抢主 Composer 的 insert/focus 桥，也不吃侧栏拖放。
   * 主会话必须保持默认 false。
   */
  isolated?: boolean;
  /** 覆盖默认「Type @ …」占位；slash / agent / 待审批文案仍优先 */
  placeholder?: string;
  /** Plan 模式：边框提示当前只读规划 */
  planMode?: boolean;
  /** 超长纯文本粘贴落盘为 txt；不传（如 ssh 项目）则保持插入正文 */
  savePastedText?: (text: string) => Promise<PastedTextFileResult>;
  /**
   * 按键瞬间读取本会话用户打过的文本，最新在前。
   * 不订阅消息流，避免流式输出把输入框打回去重渲染。不传则 ↑/↓ 仍是原生光标。
   */
  getSentHistory?: () => readonly string[];
  intentConversationId?: string;
  intentSessionModel?: DefaultModelRef;
  getRecentTurns?: () => ExtractedIntentTurns | null;
  hasConversationTurns?: boolean;
}

const isTouchRemote = (): boolean =>
  Boolean(window.electronAPI?.remote) && window.matchMedia?.('(pointer: coarse)').matches === true;

export function Composer({
  mentionConversationId,
  commands,
  onPersistent,
  running,
  busy,
  focusKey,
  pluginPresetIds = NO_PLUGIN_PRESETS,
  autoFocus = !window.electronAPI?.remote,
  enterToSend = !isTouchRemote(),
  toolbar,
  hideBuiltinImageButton = false,
  locked = false,
  awaitingApproval = false,
  approvalPromptKey,
  onRedirectApproval,
  onQueueAfterApproval,
  injectedDraft,
  injectedImages,
  injectedDraftAppend,
  onDraftConsumed,
  chatCandidates,
  onActivate,
  onSend,
  onAbort,
  queuedCount = 0,
  onSteerQueued,
  isolated = false,
  placeholder: placeholderText,
  planMode = false,
  savePastedText,
  getSentHistory,
  intentConversationId,
  intentSessionModel,
  getRecentTurns,
  hasConversationTurns,
}: ComposerProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const keybindings = useSettingsStore((s) => s.keybindings);
  const privacyMasking = useSettingsStore((s) => s.privacyMasking);
  const intentPredictionEnabled = useSettingsStore((s) => s.intentPredictionEnabled ?? false);
  const language = useSettingsStore((s) => s.language ?? 'en');
  const sendBinding = effectiveKeybindings(keybindings)['send-message'];
  const mentionPickerId = useId();
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [slashes, setSlashes] = useState<string[]>([]);
  const [recipient, setRecipient] = useState<AgentTypeMentionCandidate | undefined>();
  /** 编辑器当前内容所属的会话；首次挂载为空，让挂载时也走一遍草稿恢复 */
  const prevFocusKeyRef = useRef<string | undefined>(undefined);
  const restoringDraftRef = useRef(false);
  const draftMetaRef = useRef({ images, slashes, recipient });
  draftMetaRef.current = { images, slashes, recipient };
  const [dragging, setDragging] = useState(false);

  // 侧栏拖入(dnd-kit):会话/项目行落到输入区插 mention chip。
  // 与 OS 文件拖入(HTML5 dnd)互不干扰:两套事件体系独立。
  const { setNodeRef: setDropRef, isOver: dndOver } = useDroppable({
    id: isolated ? `isolated-composer:${focusKey ?? 'side'}` : COMPOSER_DROP_ID,
    disabled: isolated,
  });
  const [preview, setPreview] = useState<UiElementMentionCandidate | null>(null);
  const [imagePreview, setImagePreview] = useState<AttachedImage | null>(null);
  const boundIds = useRef(new Set<string>());
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const privacyMaskingRef = useRef(privacyMasking);
  privacyMaskingRef.current = privacyMasking;
  useEffect(() => {
    if (isolated) return;
    const unsubInsert = registerComposerInsert((candidate) =>
      editorRef.current?.insertMention(candidate)
    );
    const unsubText = registerComposerInsertText((text) => editorRef.current?.insertText(text));
    const unsubQuote = registerComposerInsertQuote((quote) =>
      editorRef.current?.insertQuote(quote)
    );
    const unsubFocus = registerComposerFocus(() => editorRef.current?.focus());
    const unsubUi = registerComposerInsertUiElement((candidate, image) => {
      if (image) {
        setImages((current) => [...current, { ...image, id: candidate.imageId }]);
      }
      editorRef.current?.insertMention(candidate);
      editorRef.current?.focus();
    });
    const unsubImage = registerComposerInsertImage((image) => {
      setImages((current) => [...current, { data: image.data, mimeType: image.mimeType }]);
      editorRef.current?.focus();
    });
    const unsubSubmit = registerComposerSubmitPayload((payload) => {
      if (lockedRef.current) return false;
      const mask = privacyMaskingRef.current;
      const blocked = mask.enabled ? scanUserInput(payload.text, mask).blocked : [];
      if (blocked.length > 0) {
        addToast({
          type: 'error',
          title: t('Message not sent'),
          description: t(
            'Privacy masking blocks {{kinds}}. Remove it, or change the action or allow list in Settings → Privacy.',
            { kinds: blocked.join(', ') }
          ),
        });
        return false;
      }
      return onSendRef.current(payload) !== false;
    });
    return () => {
      unsubInsert();
      unsubText();
      unsubQuote();
      unsubFocus();
      unsubUi();
      unsubImage();
      unsubSubmit();
    };
  }, [isolated, t]);
  const editorRef = useRef<MentionEditorHandle>(null);
  useEffect(() => {
    if (!focusKey) return;
    return registerComposerInsertQuote((quote) => editorRef.current?.insertQuote(quote), focusKey);
  }, [focusKey]);
  const composerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const historyCursorRef = useRef<HistoryCursor>({ kind: 'idle' });
  const [browsingHistory, setBrowsingHistory] = useState(false);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  useEffect(() => {
    if (isolated || !focusKey) return;
    return registerDraftTarget({
      key: focusKey,
      segments: () => editorRef.current?.getSegments() ?? [],
      insertText: (text) => editorRef.current?.insertText(text),
      setText: (text) => editorRef.current?.setSegments(text ? [{ type: 'text', text }] : []),
      setLiveText: (token, text) => editorRef.current?.setLiveText(token, text) ?? false,
      commitLiveText: (token, text) => editorRef.current?.commitLiveText(token, text),
      focusAtEnd: () => editorRef.current?.focusAtEnd(),
      busy: () => composingRef.current || lockedRef.current || !editorRef.current,
    });
  }, [isolated, focusKey]);
  const [popupLayout, setPopupLayout] = useState<{
    left: number;
    flyoutSide: 'left' | 'right';
  }>({ left: 0, flyoutSide: 'right' });
  // 编辑器的纯文本投影与卡片存在性（DOM 是事实源，这里只存渲染需要的派生态）
  const [editorPlain, setEditorPlain] = useState('');
  const [editorHasMentions, setEditorHasMentions] = useState(false);
  const [composing, setComposing] = useState(false);
  const draftHolder = useRef(Symbol('composer'));
  // 文本与卡片写穿 localStorage，重启后还原；只有图片和不落盘会话的草稿会丢
  const hasDraft =
    composing ||
    images.length > 0 ||
    (isolated && (editorPlain.trim() !== '' || editorHasMentions));
  useEffect(() => setUnsentDraft(draftHolder.current, hasDraft), [hasDraft]);
  useEffect(() => () => setUnsentDraft(draftHolder.current, false), []);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const mentionGroups = useMentionSearch(mentionConversationId, mentionQuery, chatCandidates);
  const mentionItems = useMemo(
    () => flattenMentionRoot(mentionGroups, mentionQuery ?? ''),
    [mentionGroups, mentionQuery]
  );
  const [slash, setSlash] = useState<SlashCompletion | null>(null);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [pluginQuery, setPluginQuery] = useState<string | null>(null);
  const [subDismissed, setSubDismissed] = useState<string | null>(null);
  const pluginItems = usePluginTriggerCandidates(pluginQuery, focusKey ?? null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [openFolderId, setOpenFolderId] = useState<MentionFolderId | null>(null);
  const [folderIndex, setFolderIndex] = useState(0);
  const slashListRef = useRef<HTMLDivElement>(null);

  /** 编辑器每次输入/光标变化回流：同步 query 与派生态，重置弹窗选中 */
  const handleEditorState = useCallback(
    (state: MentionEditorState) => {
      const key = prevFocusKeyRef.current;
      if (key && !restoringDraftRef.current) {
        drafts.set(key, { segments: state.segments, ...draftMetaRef.current }, !isolated);
      }
      if (state.plainText.trim() || state.hasMentions) onActivate?.();
      setEditorPlain(state.plainText);
      setEditorHasMentions(state.hasMentions);
      if (historyCursorRef.current.kind === 'browsing') {
        const meta = draftMetaRef.current;
        const emptied =
          state.plainText.replaceAll('\uFFFC', '').trim().length === 0 &&
          !state.hasMentions &&
          meta.images.length === 0 &&
          meta.slashes.length === 0 &&
          meta.recipient === undefined;
        if (emptied) {
          historyCursorRef.current = { kind: 'idle' };
          setBrowsingHistory(false);
        }
      }
      const nextBound = new Set(
        state.segments
          .filter((segment) => segment.type === 'ui-element' && segment.imageId)
          .map((segment) => (segment.type === 'ui-element' ? segment.imageId : ''))
      );
      const dropped = [...boundIds.current].filter((id) => !nextBound.has(id));
      boundIds.current = nextBound;
      if (dropped.length > 0) {
        setImages((current) => unbindImages(current, dropped));
        setPreview((current) => (current && dropped.includes(current.imageId) ? null : current));
      }
      setMentionQuery((previous) => {
        if (previous !== state.mentionQuery) {
          setActiveIndex(0);
          setOpenFolderId(null);
          setFolderIndex(0);
        }
        return state.mentionQuery;
      });
      setSlash((current) =>
        current?.query === state.slash?.query && current?.scope === state.slash?.scope
          ? current
          : (state.slash ?? null)
      );
      setSkillQuery(state.skillQuery);
      setPluginQuery(state.pluginQuery);
    },
    [onActivate, isolated]
  );

  // 图片、斜杠命令、收件人变化也写穿；文本由 handleEditorState 每次输入写
  useEffect(() => {
    const key = prevFocusKeyRef.current;
    if (!key) return;
    drafts.set(
      key,
      { segments: editorRef.current?.getSegments() ?? [], images, slashes, recipient },
      !isolated
    );
  }, [images, slashes, recipient, isolated]);

  const forgetSentDraft = useCallback(() => {
    const key = prevFocusKeyRef.current;
    if (key) drafts.delete(key);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focusKey is a switch signal; values are captured at switch time.
  useEffect(() => {
    const previous = prevFocusKeyRef.current;
    let prefill: string | undefined;
    if (previous !== focusKey) {
      historyCursorRef.current = { kind: 'idle' };
      setBrowsingHistory(false);
      if (previous) {
        const saved = {
          segments: editorRef.current?.getSegments() ?? [],
          images,
          slashes,
          recipient,
        };
        drafts.set(previous, saved, !isolated);
        setUnsentDraft(`draft:${previous}`, composerDraftLostOnRestart(saved, !isolated));
      }
      const draft = focusKey ? drafts.get(focusKey) : undefined;
      // 存着的草稿回到编辑器，由下面按编辑器内容报
      if (focusKey) setUnsentDraft(`draft:${focusKey}`, false);
      prefill = focusKey ? takePendingDraft(focusKey) : undefined;
      prevFocusKeyRef.current = focusKey;
      // 预填会经 handleEditorState 写进新会话，先换成新会话的元数据，免得带上上一个会话的
      draftMetaRef.current = {
        images: draft?.images ?? [],
        slashes: draft?.slashes ?? [],
        recipient: draft?.recipient,
      };
      // 预填要写进新会话的草稿；原样还原的不必回写
      restoringDraftRef.current = !prefill;
      editorRef.current?.setSegments(
        prefill ? [{ type: 'text', text: prefill }] : (draft?.segments ?? [])
      );
      restoringDraftRef.current = false;
      boundIds.current = new Set(
        (draft?.segments ?? [])
          .filter((segment) => segment.type === 'ui-element' && segment.imageId)
          .map((segment) => (segment.type === 'ui-element' ? segment.imageId : ''))
      );
      setImages(draft?.images ?? []);
      setSlashes(draft?.slashes ?? []);
      setRecipient(draft?.recipient);
      setMentionQuery(null);
      setSlash(null);
      setSkillQuery(null);
      setSubDismissed(null);
      setActiveIndex(0);
      setOpenFolderId(null);
      setFolderIndex(0);
    }
    if (autoFocus) editorRef.current?.focus();
    // focus() 在没有前置胶囊时不会移动光标。预填要停在开场白末尾，方便接着写。
    if (prefill) editorRef.current?.focusAtEnd();
  }, [focusKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: injected content is an external one-shot signal.
  useEffect(() => {
    if (!injectedDraft && !injectedImages?.length) return;
    const draft = applyInjectedDraft(
      { segments: editorRef.current?.getSegments() ?? [], images, slashes },
      { text: injectedDraft, images: injectedImages },
      injectedDraftAppend
    );
    setSlashes(draft.slashes);
    setImages(draft.images);
    editorRef.current?.setSegments(draft.segments);
    onDraftConsumed?.();
    window.setTimeout(() => editorRef.current?.focus(), 0);
  }, [injectedDraft, injectedImages, injectedDraftAppend]);

  const soleSlash = slashes.length === 1 ? slashes[0]! : null;
  const subQuery = slashSubcommandQuery(soleSlash, editorPlain.replaceAll('\uFFFC', ''));
  const slashResults = filterComposerCommands(commands, slash, skillQuery);
  const subResults =
    slash === null &&
    skillQuery === null &&
    subQuery !== null &&
    !(subDismissed !== null && subDismissed === soleSlash)
      ? filterSlashSubcommands(soleSlash, subQuery)
      : [];

  useEffect(() => {
    if (subQuery === null) setSubDismissed(null);
  }, [subQuery]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset highlight when the filter token changes
  useEffect(() => {
    setActiveIndex(0);
  }, [slash?.query, slash?.scope, skillQuery, subQuery, pluginQuery]);

  useEffect(() => {
    const item = slashListRef.current?.children[activeIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const pickMention = useCallback((candidate: MentionCandidate) => {
    if (candidate.kind === 'mcp-tool') {
      editorRef.current?.consumeToken('@');
      // insertText 会补一个占位空格（同插件候选插入），wire 文本序列化时会 trim 掉尾部
      editorRef.current?.insertText(candidate.wireName);
      setMentionQuery(null);
      return;
    }
    if (candidate.kind === 'agent-type') {
      editorRef.current?.consumeToken('@');
      setRecipient(candidate);
      setMentionQuery(null);
      return;
    }
    // 文件/会话都是内联原子卡片：替换当前 @token，位置/顺序语义天然保留
    editorRef.current?.insertMention(candidate);
    setMentionQuery(null);
  }, []);

  const pickPlugin = useCallback(
    (candidate: PluginCandidate) => {
      setPluginQuery(null);
      void pickPluginCandidate(candidate, focusKey ?? null).then((text) => {
        const editor = editorRef.current;
        if (!editor) return;
        editor.consumeToken('#');
        if (text) editor.insertText(text);
      });
    },
    [focusKey]
  );

  const popupKind =
    mentionQuery !== null && mentionItems.length > 0
      ? 'mention'
      : pluginQuery !== null && pluginItems.length > 0
        ? 'plugin'
        : slashResults.length > 0
          ? 'slash'
          : subResults.length > 0
            ? 'slash-sub'
            : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: 光标移动、picker 挂载、flyout 打开都要重测宽高
  useLayoutEffect(() => {
    if (popupKind !== 'mention') return;
    const container = composerRef.current;
    if (!container) return;
    const sync = () => {
      const containerRect = container.getBoundingClientRect();
      const picker = container.querySelector('[data-slot="mention-picker"]');
      const listbox = picker?.querySelector('[role="listbox"]');
      const flyout = picker?.querySelector('[data-slot="mention-flyout"]');
      const anchor = editorRef.current?.getMentionAnchorRect();
      const next = mentionPopupLayout({
        anchorLeft: anchor ? anchor.left - containerRect.left : 0,
        containerWidth: containerRect.width,
        popupWidth: listbox instanceof HTMLElement ? listbox.offsetWidth : 280,
        flyoutWidth: flyout instanceof HTMLElement ? flyout.offsetWidth : 252,
        flyoutGap: 4,
      });
      setPopupLayout((previous) =>
        previous.left === next.left && previous.flyoutSide === next.flyoutSide ? previous : next
      );
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [mentionQuery, editorPlain, openFolderId, popupKind]);
  const popupLength =
    popupKind === 'mention'
      ? mentionItems.length
      : popupKind === 'plugin'
        ? pluginItems.length
        : popupKind === 'slash-sub'
          ? subResults.length
          : slashResults.length;

  const applySlashSubcommand = useCallback(
    (name: string, sendNow: boolean) => {
      const segments: MentionSegment[] = [{ type: 'text', text: name }];
      editorRef.current?.setSegments(segments);
      if (!sendNow) return;
      const payload = createEditorPayload({
        segments,
        slashes,
        images,
        recipient,
      });
      if (onSend(payload) === false) return;
      editorRef.current?.clear();
      setImages([]);
      setSlashes([]);
      setRecipient(undefined);
      setMentionQuery(null);
      setSlash(null);
      setSkillQuery(null);
      setSubDismissed(null);
      forgetSentDraft();
    },
    [images, onSend, recipient, slashes, forgetSentDraft]
  );

  /** 插件命令选中即执行，不进草稿；其它斜杠命令变成芯片随消息发送 */
  const pickSlash = useCallback(
    (name: string) => {
      editorRef.current?.consumeToken(skillQuery !== null ? '$' : '/');
      setSlash(null);
      setSkillQuery(null);
      if (name === '/persistent' && onPersistent) {
        onPersistent();
        return;
      }
      const command = pluginCommandFor(name);
      if (!command) {
        // pushSlash 有意让「一个应用级命令」和「技能链」互斥；互斥不能让用户已选的芯片
        // 无声消失，所以先拒绝并说清代价，等他删掉再选。
        const picked = pickSlashChip(slashes, name);
        if (picked.dropped.length > 0) {
          addToast({
            type: 'info',
            title: t('Cannot combine commands and skills'),
            description: t('Picking {{next}} would drop {{lost}}. Remove it first.', {
              next: name,
              lost: picked.dropped.join(' '),
            }),
          });
          return;
        }
        setSlashes(picked.slashes);
        return;
      }
      void runPluginCommand(command, isolated ? null : (focusKey ?? null)).then((error) => {
        if (error)
          addToast({ type: 'error', title: t('Plugin command failed'), description: error });
      });
    },
    [skillQuery, slashes, isolated, focusKey, onPersistent, t]
  );

  // 已禁用的技能在 ChatView 里就被滤掉、到不了 commands，这里无需再筛一遍
  const skillNames = useMemo(
    () => commands.flatMap(({ name }) => (name.startsWith('/skill:') ? [name.slice(7)] : [])),
    [commands]
  );

  /** 粘贴文本里的 $技能名 变芯片；会挤掉已有芯片时拒绝并原样粘贴 */
  const applyPastedSkills = useCallback(
    (text: string) => {
      const { slashes: hits, rest } = extractPastedSkills(text, skillNames);
      if (hits.length === 0) return false;
      let next = slashes;
      for (const name of hits) {
        const picked = pickSlashChip(next, name);
        if (picked.dropped.length > 0) {
          addToast({
            type: 'info',
            title: t('Cannot combine commands and skills'),
            description: t('Pasting {{names}} would drop {{lost}}. Remove it first.', {
              names: hits.join(' '),
              lost: picked.dropped.join(' '),
            }),
          });
          return false;
        }
        next = picked.slashes;
      }
      // 与 MentionEditor 默认粘贴同一条路：替换选区、进撤销栈，不像 insertText 那样补 nbsp。
      // 只剩空白时插空串：选区照样被替换，光标折叠时是空操作。
      // 浏览器拒绝插入时退回直接插节点：芯片已经要加上去了，正文不能悄悄丢。
      const body = rest.trim() === '' ? '' : rest;
      if (!document.execCommand('insertText', false, body) && body)
        editorRef.current?.insertText(body);
      setSlashes(next);
      return true;
    },
    [slashes, skillNames, t]
  );

  const pickActive = useCallback(
    (submitSubcommand = false) => {
      if (popupKind === 'mention') {
        if (openFolderId) {
          const candidate = mentionGroups[openFolderId][folderIndex];
          if (candidate) pickMention(candidate);
          return;
        }
        const item = mentionItems[activeIndex];
        if (item?.type === 'item') pickMention(item.candidate);
      } else if (popupKind === 'plugin') {
        const item = pluginItems[activeIndex];
        if (item) pickPlugin(item);
      } else if (popupKind === 'slash') {
        const item = slashResults[activeIndex];
        if (item) pickSlash(item.name);
      } else if (popupKind === 'slash-sub') {
        const item = subResults[activeIndex];
        if (!item) return;
        applySlashSubcommand(item.name, submitSubcommand);
      }
    },
    [
      activeIndex,
      folderIndex,
      openFolderId,
      mentionGroups,
      mentionItems,
      pickMention,
      pickPlugin,
      pluginItems,
      popupKind,
      slashResults,
      pickSlash,
      subResults,
      applySlashSubcommand,
    ]
  );

  const content = editorPlain.replaceAll('\uFFFC', '').trim();
  const hasContent = Boolean(
    content || slashes.length > 0 || images.length > 0 || editorHasMentions
  );
  const agentRecipient = recipient !== undefined;
  const inApprovalRedirectMode = awaitingApproval && !agentRecipient;
  const approvalGuardEpoch = awaitingApproval
    ? `${focusKey ?? ''}\u0000${approvalPromptKey ?? 'active'}`
    : null;
  const [guardedEpoch, setGuardedEpoch] = useState<string | null>(approvalGuardEpoch);
  const prevApprovalEpochRef = useRef<string | null>(approvalGuardEpoch);
  const redirectGuardActive =
    approvalGuardEpoch !== null &&
    (guardedEpoch === approvalGuardEpoch || prevApprovalEpochRef.current !== approvalGuardEpoch);
  const redirectGuardActiveRef = useRef(redirectGuardActive);
  redirectGuardActiveRef.current = redirectGuardActive;

  useEffect(() => {
    prevApprovalEpochRef.current = approvalGuardEpoch;
    if (approvalGuardEpoch === null) {
      setGuardedEpoch(null);
      return;
    }
    setGuardedEpoch(approvalGuardEpoch);
    const timer = window.setTimeout(() => {
      setGuardedEpoch((current) => (current === approvalGuardEpoch ? null : current));
    }, APPROVAL_REDIRECT_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [approvalGuardEpoch]);

  const effectiveBusy = busy && !agentRecipient;
  const [toolbarPluginClaims, setToolbarPluginClaims] = useState(0);
  const claimToolbarPlugins = useCallback(() => {
    setToolbarPluginClaims((count) => count + 1);
    return () => setToolbarPluginClaims((count) => Math.max(0, count - 1));
  }, []);
  const pluginSessionId = isolated ? null : (focusKey ?? null);
  const pluginDraft = editorPlain.replaceAll('\uFFFC', '');
  const pluginSlotProps = useMemo(
    () => ({
      sessionId: pluginSessionId,
      draft: pluginDraft,
      busy: locked,
      pluginPresetIds,
    }),
    [pluginSessionId, pluginDraft, locked, pluginPresetIds]
  );
  const pluginToolbarHost = useMemo(
    () => ({ props: pluginSlotProps, claim: claimToolbarPlugins }),
    [pluginSlotProps, claimToolbarPlugins]
  );
  // 仅快捷键触发，无绑定时不提示
  const steerAvailable =
    running && queuedCount > 0 && onSteerQueued !== undefined && enterToSend && !!sendBinding;
  const steerable =
    steerAvailable && !hasContent && !agentRecipient && !locked && !awaitingApproval;
  const intent = useIntentPrediction({
    enabled: intentPredictionEnabled,
    conversationId: intentConversationId,
    isolated,
    locked,
    running,
    busy,
    awaitingApproval,
    steerAvailable,
    isEmpty: !hasContent && !agentRecipient,
    hasPopup: popupKind !== null,
    composing,
    browsingHistory,
    language,
    sessionModel: intentSessionModel,
    getRecentTurns,
    hasConversationTurns,
    allowFocusTrigger: !isMobile,
  });
  const { accept: acceptIntent } = intent;
  const acceptIntentSuggestion = useCallback(() => {
    const suggestion = acceptIntent();
    if (!suggestion) return;
    editorRef.current?.insertText(suggestion);
    editorRef.current?.focusAtEnd();
  }, [acceptIntent]);
  const privacyScan = useMemo(
    () => (privacyMasking.enabled && content ? scanUserInput(content, privacyMasking) : null),
    [content, privacyMasking]
  );

  const handleSend = (mode?: 'redirect' | 'queue') => {
    if (!hasContent || locked) return;
    const effectiveMode = mode ?? (inApprovalRedirectMode ? 'redirect' : 'default');
    // 审批卡片刚弹出的 1.5s 内拦截重定向提交，避免正在按 Enter 的用户误拒新审批
    if (effectiveMode === 'redirect' && redirectGuardActiveRef.current) return;
    const payload = createEditorPayload({
      segments: editorRef.current?.getSegments() ?? [],
      slashes,
      images,
      recipient,
    });
    // 拦截类在乐观回显之前拒绝：不会发给 worker，草稿保留
    const blocked = privacyMasking.enabled
      ? scanUserInput(payload.text, privacyMasking).blocked
      : [];
    if (blocked.length > 0) {
      addToast({
        type: 'error',
        title: t('Message not sent'),
        description: t(
          'Privacy masking blocks {{kinds}}. Remove it, or change the action or allow list in Settings → Privacy.',
          { kinds: blocked.join(', ') }
        ),
      });
      return;
    }
    const deliver =
      effectiveMode === 'redirect'
        ? (onRedirectApproval ?? onSend)
        : effectiveMode === 'queue'
          ? (onQueueAfterApproval ?? onSend)
          : onSend;
    if (deliver(payload) === false) return;
    historyCursorRef.current = { kind: 'idle' };
    setBrowsingHistory(false);
    editorRef.current?.clear();
    setImages([]);
    setSlashes([]);
    setRecipient(undefined);
    setMentionQuery(null);
    setSlash(null);
    setSkillQuery(null);
    setSubDismissed(null);
    forgetSentDraft();
  };

  const ingestFiles = useCallback((files: File[]) => {
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
          setImages((current) => [...current, { data: base64, mimeType: file.type }]);
        };
        reader.readAsDataURL(file);
        continue;
      }
      const filePath = window.electronAPI.files.pathForFile(file);
      const remote = window.electronAPI.remote;
      if (!filePath && remote) {
        void remote
          .upload(file)
          .then((hostPath) => {
            if (hostPath) editorRef.current?.insertFileChip(hostPath);
          })
          .catch(() => {});
        continue;
      }
      if (!filePath) continue;
      // 拖入的文件在光标处插原子卡片，位置/顺序语义保留
      editorRef.current?.insertFileChip(filePath);
    }
  }, []);

  useEffect(() => {
    if (isolated) return;
    const offFiles = registerComposerIngestFiles((files) => {
      ingestFiles(files);
      editorRef.current?.focus();
    });
    const offPaths = registerComposerInsertPaths((paths) => {
      for (const path of paths) editorRef.current?.insertFileChip(path);
      editorRef.current?.focus();
    });
    return () => {
      offFiles();
      offPaths();
    };
  }, [isolated, ingestFiles]);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const isComposing = event.nativeEvent.isComposing || composingRef.current;
    if (popupKind) {
      const activeItem = popupKind === 'mention' ? mentionItems[activeIndex] : undefined;
      const action = resolvePopupKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        isComposing,
        activeIndex,
        itemCount: popupLength,
        folderOpen: popupKind === 'mention' && openFolderId !== null,
        activeIsFolder: popupKind === 'mention' && activeItem?.type === 'folder',
        folderIndex,
        folderItemCount: openFolderId ? mentionGroups[openFolderId].length : 0,
      });
      if (action.type === 'move') {
        event.preventDefault();
        setActiveIndex(action.index);
        setOpenFolderId(null);
        return;
      }
      if (action.type === 'move-folder') {
        event.preventDefault();
        setFolderIndex(action.index);
        return;
      }
      if (action.type === 'open-folder') {
        event.preventDefault();
        if (activeItem?.type === 'folder') setOpenFolderId(activeItem.id);
        setFolderIndex(0);
        return;
      }
      if (action.type === 'close-folder') {
        event.preventDefault();
        event.stopPropagation();
        setOpenFolderId(null);
        return;
      }
      if (action.type === 'pick') {
        event.preventDefault();
        pickActive(popupKind === 'slash-sub' && event.key === 'Enter');
        return;
      }
      if (action.type === 'close') {
        event.preventDefault();
        event.stopPropagation();
        editorRef.current?.dismissToken();
        setMentionQuery(null);
        setSlash(null);
        setSkillQuery(null);
        setPluginQuery(null);
        setOpenFolderId(null);
        if (popupKind === 'slash-sub') setSubDismissed(soleSlash);
        return;
      }
    }
    if (isComposing) return;
    if (
      event.key === 'Tab' &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      intent.state.phase === 'ready'
    ) {
      event.preventDefault();
      acceptIntentSuggestion();
      return;
    }
    if (event.key === 'Escape' && canDismissGhost(intent.state)) {
      event.preventDefault();
      event.stopPropagation();
      intent.dismiss();
      return;
    }
    if (
      !popupKind &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const draft = (editorRef.current?.getSegments() ?? [])
        .map((segment) => (segment.type === 'text' ? segment.text : ''))
        .join('');
      const result = nextHistoryCursor({
        key: event.key,
        cursor: historyCursorRef.current,
        history: getSentHistory?.() ?? [],
        canEnter: !hasContent && !agentRecipient,
        caret: editorRef.current?.caretEdge() ?? 'middle',
        singleLine: editorRef.current?.singleLine() ?? true,
        draft,
      });
      if (result.type !== 'ignore') {
        event.preventDefault();
        if (result.type === 'stay') return;
        if (result.type === 'exit') {
          historyCursorRef.current = { kind: 'idle' };
          setBrowsingHistory(false);
          editorRef.current?.clear();
          editorRef.current?.placeCaret('end');
          return;
        }
        historyCursorRef.current = result.cursor;
        setBrowsingHistory(result.cursor.kind === 'browsing');
        editorRef.current?.setSegments([{ type: 'text', text: result.text }]);
        editorRef.current?.placeCaret(result.caret);
        return;
      }
    }
    const pressed = eventToBinding(event);
    if (
      !isolated &&
      pressed &&
      pressed === effectiveKeybindings(useSettingsStore.getState().keybindings)['switch-model']
    ) {
      event.preventDefault();
      requestOpenChatModelPicker();
      return;
    }
    if (
      event.key === 'Backspace' &&
      slashes.length > 0 &&
      content.length === 0 &&
      !editorHasMentions
    ) {
      event.preventDefault();
      setSlashes((current) => current.slice(0, -1));
      return;
    }
    // 文件/会话卡片是 cE=false 原子块，Backspace 浏览器原生整块删除；
    // 光标不紧贴前置胶囊时（MentionEditor 已处理紧贴的情况），编辑器全空也删掉 recipient
    if (
      event.key === 'Backspace' &&
      recipient &&
      editorRef.current?.isEmpty() &&
      slashes.length === 0
    ) {
      event.preventDefault();
      setRecipient(undefined);
      return;
    }
    if (enterToSend && !popupKind) {
      const pressedSend = eventToBinding(event, { allowBare: true });
      if (pressedSend === sendBinding) {
        event.preventDefault();
        if (steerable) onSteerQueued?.();
        else handleSend();
      }
    }
  };

  return (
    <div ref={composerRef} className="relative">
      {popupKind === 'mention' && (
        <MentionPicker
          id={mentionPickerId}
          groups={mentionGroups}
          query={mentionQuery ?? ''}
          activeIndex={activeIndex}
          onActiveIndexChange={setActiveIndex}
          openFolderId={openFolderId}
          folderIndex={folderIndex}
          onOpenFolderIdChange={setOpenFolderId}
          onFolderIndexChange={setFolderIndex}
          onSelect={pickMention}
          left={popupLayout.left}
          flyoutSide={popupLayout.flyoutSide}
        />
      )}
      {popupKind === 'plugin' && (
        <div
          ref={slashListRef}
          role="listbox"
          aria-label={t('Plugin suggestions')}
          className="absolute bottom-full left-0 z-10 mb-1.5 max-h-64 w-full overflow-y-auto rounded-lg border bg-popover p-1 shadow-md"
        >
          {pluginItems.map((candidate, index) => (
            <button
              key={candidate.key}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pickPlugin(candidate)}
              onMouseMove={() => setActiveIndex(index)}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs',
                index === activeIndex && 'bg-foreground/10'
              )}
            >
              <span className="shrink-0 font-mono text-muted-foreground">#</span>
              <span className="shrink-0 font-medium">{candidate.item.label}</span>
              {candidate.item.detail && (
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {candidate.item.detail}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {(popupKind === 'slash' || popupKind === 'slash-sub') && (
        <ComposerCommandList
          items={popupKind === 'slash' ? slashResults : subResults}
          activeIndex={activeIndex}
          skillQuery={skillQuery}
          onActiveIndexChange={setActiveIndex}
          onPick={(item) => {
            if (popupKind === 'slash') pickSlash(item.name);
            else applySlashSubcommand(item.name, false);
          }}
        />
      )}
      {isMobile && popupKind === null && (
        <ComposerIntentBar
          state={intent.state}
          loadingPhrase={t(intent.loadingPhraseKey)}
          onAccept={acceptIntentSuggestion}
          onRefresh={intent.refresh}
          onDismiss={intent.dismiss}
        />
      )}

      <div
        ref={setDropRef}
        data-slot="composer"
        data-enso="composer"
        className={cn(
          'rounded-[24px] border bg-card shadow-[0_2px_6px_rgb(0_0_0/0.03),0_12px_32px_rgb(0_0_0/0.07)] transition-[border-color,box-shadow] duration-200 focus-within:border-foreground/20 [.dark_&]:shadow-[0_2px_6px_rgb(0_0_0/0.2),0_12px_32px_rgb(0_0_0/0.3)]',
          (dragging || dndOver) && 'border-brand/50 bg-brand/5',
          (agentRecipient || planMode) && 'border-primary/35 shadow-primary/5'
        )}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={(event) => {
          const files = Array.from(event.dataTransfer.files);
          if (files.length === 0) return;
          event.preventDefault();
          setDragging(false);
          ingestFiles(files);
        }}
      >
        {images.filter((image) => !image.id).length > 0 && (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {images
              .filter((image) => !image.id)
              .map((image, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: attachments have no stable id.
                <div key={index} className="group relative">
                  <button
                    type="button"
                    onClick={() => setImagePreview(image)}
                    className="block rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    aria-label={t('Preview')}
                  >
                    <img
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt=""
                      className="h-16 w-16 rounded-md border object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => setImages((current) => removeComposerImage(current, image))}
                    className="absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
          </div>
        )}
        <div className={cn('px-4', images.length > 0 ? 'pt-1.5' : 'pt-3.5')}>
          {/* 输入框与意图预测条叠在同一个 grid 单元格：预测文字换行要撑高输入区，不能溢出盖住工具条 */}
          <div className="relative grid">
            <MentionEditor
              ref={editorRef}
              className="col-start-1 row-start-1"
              slashes={slashes}
              recipient={recipient}
              onRemoveSlash={(name) =>
                setSlashes((current) => current.filter((item) => item !== name))
              }
              onRemoveRecipient={() => setRecipient(undefined)}
              onPrefixChange={(prefix) => {
                setSlashes(prefix.slashes);
                setRecipient(prefix.recipient);
              }}
              placeholder={
                (!isMobile && intent.overlayActive) || slashes.length > 0
                  ? ''
                  : agentRecipient
                    ? t('Message the selected Agent…')
                    : awaitingApproval
                      ? t('Type to redirect this approval (denies pending action)…')
                      : steerAvailable
                        ? t('Press {{key}} to steer the next queued message into this round…', {
                            key: formatBinding(sendBinding),
                          })
                        : placeholderText
                          ? placeholderText
                          : running
                            ? t('Message will queue until this round finishes…')
                            : t('Type @ to choose a file or Agent')
              }
              disabled={locked}
              onStateChange={handleEditorState}
              onFocus={intent.onEditorFocus}
              onBlur={intent.onEditorBlur}
              onPointerDown={intent.onEditorFocus}
              onChipActivate={(segment) => {
                if (segment.type === 'ui-element') {
                  setPreview({
                    kind: 'ui-element',
                    id: segment.id,
                    label: segment.label,
                    path: segment.path,
                    text: segment.text,
                    imageId: segment.imageId,
                  });
                }
              }}
              onKeyDown={handleKeyDown}
              onPasteText={(text) => {
                const threshold = useSettingsStore.getState().pastedTextFileMinChars;
                if (!savePastedText || !pastedTextFileContent(text, threshold))
                  return applyPastedSkills(text);
                void savePastedText(text)
                  .catch((): PastedTextFileResult => ({ ok: false, error: 'unavailable' }))
                  .then((result) => {
                    const editor = editorRef.current;
                    if (!result.ok) editor?.insertText(text);
                    else
                      editor?.insertFileChip(
                        result.path,
                        `${PASTED_TEXT_FILE_NAME} · ${t('{{count}} chars', { count: result.chars.toLocaleString() })}`
                      );
                  });
                return true;
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length === 0) return;
                event.preventDefault();
                ingestFiles(files);
              }}
              onCompositionStart={() => {
                composingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                setComposing(false);
              }}
              ariaProps={{
                role: 'combobox',
                'aria-autocomplete': 'list',
                'aria-expanded': popupKind !== null,
                'aria-controls': popupKind === 'mention' ? mentionPickerId : undefined,
                'aria-activedescendant':
                  popupKind === 'mention'
                    ? openFolderId
                      ? `${mentionPickerId}-sub-${folderIndex}`
                      : `${mentionPickerId}-option-${activeIndex}`
                    : undefined,
              }}
            />
            {!isMobile && (
              <ComposerGhostOverlay
                state={intent.state}
                loadingPhrase={t(intent.loadingPhraseKey)}
                showIdleRefresh={intent.showIdleRefresh}
                onRefresh={intent.refresh}
              />
            )}
          </div>
        </div>
        {agentRecipient && <p className="sr-only">{t('Send only to the selected Agent')}</p>}
        <div
          data-ui-slot="composer-toolbar"
          className="flex items-center justify-between gap-1.5 px-3 pt-0.5 pb-2.5"
        >
          <div
            className={cn(
              'flex min-w-0 flex-1 items-center',
              isMobile ? 'gap-0.5 overflow-x-auto [scrollbar-width:none]' : 'gap-1 overflow-hidden'
            )}
          >
            {!hideBuiltinImageButton && (
              <>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    ingestFiles(Array.from(event.target.files ?? []));
                    event.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => imageInputRef.current?.click()}
                  aria-label={t('Attach image')}
                  title={t('Attach image')}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 max-md:size-[32px]"
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            {toolbarPluginClaims === 0 && <PluginComposerSlots side="left" {...pluginSlotProps} />}
            <ComposerPluginSlotsContext.Provider value={pluginToolbarHost}>
              {toolbar}
            </ComposerPluginSlotsContext.Provider>
            {!isolated && <PluginStatusItems sessionId={pluginSlotProps.sessionId} />}
            {toolbarPluginClaims === 0 && <PluginComposerSlots side="right" {...pluginSlotProps} />}
            {privacyScan && (privacyScan.blocked.length > 0 || privacyScan.masked > 0) && (
              <span
                className={cn(
                  'flex shrink-0 items-center gap-1 text-[11px]',
                  privacyScan.blocked.length > 0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-sky-600 dark:text-sky-400'
                )}
                data-privacy-precheck
              >
                {privacyScan.blocked.length > 0 ? (
                  <ShieldX className="size-3.5" />
                ) : (
                  <Shield className="size-3.5" />
                )}
                {privacyScan.blocked.length > 0
                  ? t('Will be blocked: {{kinds}}', { kinds: privacyScan.blocked.join(', ') })
                  : t('{{count}} will be masked', { count: privacyScan.masked })}
              </span>
            )}
          </div>
          {/* 生成中且输入为空才显示停止；有草稿则保持发送，待审批期间提供主重定向与次级「审批后排队」 */}
          {effectiveBusy && !hasContent ? (
            <Button
              variant="outline"
              size="icon"
              data-ui-slot="composer-stop"
              className="size-8 shrink-0 rounded-full"
              onClick={onAbort}
              aria-label={t('Stop')}
            >
              <CircleStop className="h-4 w-4" />
            </Button>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5">
              {inApprovalRedirectMode && hasContent && (
                <button
                  type="button"
                  data-approval-action="queue"
                  disabled={locked}
                  onClick={() => handleSend('queue')}
                  title={t('Queue message to send after approval is resolved')}
                  className="h-8 shrink-0 rounded-full border border-border/70 px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
                >
                  {t('Queue after approval')}
                </button>
              )}
              <Button
                size="icon"
                data-ui-slot="composer-send"
                className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-35"
                data-approval-action={inApprovalRedirectMode ? 'redirect' : undefined}
                data-approval-guard={
                  inApprovalRedirectMode ? (redirectGuardActive ? 'active' : 'ready') : undefined
                }
                onClick={() => handleSend()}
                disabled={!hasContent || locked || (inApprovalRedirectMode && redirectGuardActive)}
                aria-label={
                  agentRecipient
                    ? t('Send only to the selected Agent')
                    : inApprovalRedirectMode
                      ? redirectGuardActive
                        ? t('Wait a moment before redirecting approval')
                        : t('Redirect approval')
                      : t('Send')
                }
                title={
                  agentRecipient
                    ? t('Send only to the selected Agent')
                    : inApprovalRedirectMode
                      ? redirectGuardActive
                        ? t('Wait a moment before redirecting the new approval')
                        : t('Redirect approval (denies pending action)')
                      : enterToSend
                        ? sendBinding
                          ? `${t('Send')} ${formatBinding(sendBinding)}`
                          : t('Send')
                        : t('Send')
                }
              >
                <ArrowUp className="h-4 w-4" />
              </Button>
            </div>
          )}
        </div>
      </div>
      <Dialog open={preview !== null} onOpenChange={(open) => !open && setPreview(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{preview?.label ?? t('Selected UI element')}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="space-y-2 text-xs">
            {preview && (
              <>
                <p className="text-muted-foreground break-all">{preview.path}</p>
                {preview.text && <p>{preview.text}</p>}
                {(() => {
                  const image = images.find((item) => item.id === preview.imageId);
                  return image ? (
                    <img
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt=""
                      className="max-h-72 w-full rounded-md border object-contain"
                    />
                  ) : null;
                })()}
              </>
            )}
          </DialogPanel>
        </DialogContent>
      </Dialog>
      <Dialog open={imagePreview !== null} onOpenChange={(open) => !open && setImagePreview(null)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t('Preview')}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {imagePreview && (
              <img
                src={`data:${imagePreview.mimeType};base64,${imagePreview.data}`}
                alt=""
                className="max-h-[80vh] w-full rounded-md object-contain"
              />
            )}
          </DialogPanel>
        </DialogContent>
      </Dialog>
    </div>
  );
}
