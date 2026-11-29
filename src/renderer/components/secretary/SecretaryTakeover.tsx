import { secretaryAvatarUrl } from '@shared/localImage';
import { takeoverOf } from '@shared/secretary/origin';
import type { SecretaryTakeoverView } from '@shared/types/secretary';
import { UserRoundCheck, X } from 'lucide-react';
import { useState } from 'react';
import { addToast } from '@/components/ui/toast';
import { Tooltip, TooltipPopup, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import { useSecretaryStore } from '@/stores/secretary';
import { SecretaryFace } from './SecretaryFace';

export function useTakeover(conversationId: string): SecretaryTakeoverView | undefined {
  return useSecretaryStore(
    (state) =>
      takeoverOf(state.states, conversationId)?.takeover ??
      state.secretary.takeovers.find((entry) => entry.conversationId === conversationId)
  );
}

function useTakeoverOwner(conversationId: string | undefined): {
  secretaryId?: string;
  name: string;
  color?: string;
  image?: string;
} {
  const { t } = useI18n();
  const ownerId = useSecretaryStore((state) => {
    const found = conversationId ? takeoverOf(state.states, conversationId)?.secretaryId : null;
    return found ?? state.focusedId ?? undefined;
  });
  const face = useSecretaryStore((state) => {
    const owned = ownerId ? state.states[ownerId] : undefined;
    const summary = ownerId ? state.secretaries.find((entry) => entry.id === ownerId) : undefined;
    return (
      (ownerId && state.focusedId === ownerId ? state.secretary.profile : owned?.profile) ??
      summary ??
      state.secretary.profile
    );
  });
  const avatar = face?.avatar ?? undefined;
  return {
    secretaryId: ownerId,
    name: face?.name?.trim() || t('Secretary'),
    color: avatar?.color,
    image: avatar?.imageVersion
      ? secretaryAvatarUrl(avatar.imageVersion, avatar.imageHash, ownerId)
      : undefined,
  };
}

/** 侧栏标识：与「由秘书派出」统一成 14px 小头像，不再用文字胶囊挤占会话标题，悬停写明接管秘书 */
export function SecretaryTakeoverBadge({ conversationId }: { conversationId?: string } = {}) {
  const { t } = useI18n();
  const owner = useTakeoverOwner(conversationId);
  const label = t('Managed by {{name}}', { name: owner.name });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-enso="secretary-takeover"
            role="img"
            aria-label={label}
            className="relative flex size-3.5 shrink-0 items-center justify-center group-hover:hidden"
          />
        }
      >
        <SecretaryFace
          name={owner.name}
          color={owner.color}
          image={owner.image}
          enso="secretary-takeover-face"
          className="size-3.5 rounded-[4px] text-[8px] ring-1 ring-primary/50"
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * 会话顶栏：接管中显示标识，点 × 收回。
 * 逐个授权只走秘书提出的确认卡，这里不再给「交给秘书接管」按钮。
 */
export function SecretaryTakeoverControl({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const takeover = useTakeover(conversationId);
  const [busy, setBusy] = useState(false);
  const { name } = useTakeoverOwner(conversationId);

  const run = async (action: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    try {
      const result = await action();
      if (!result.ok)
        addToast({ type: 'error', title: t('Takeover failed'), description: result.error });
    } finally {
      setBusy(false);
    }
  };

  if (!takeover) return null;
  return (
    <span
      data-enso="secretary-takeover-chip"
      className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-primary/10 pr-0.5 pl-2 text-[11px] text-primary"
      title={t('{{name}} is managing this session: it may message and stop it.', { name })}
    >
      <UserRoundCheck className="size-3.5" />
      {t('Managed by {{name}}', { name })}
      <button
        type="button"
        data-enso="secretary-takeover-revoke"
        disabled={busy}
        aria-label={t('Take back from {{name}}', { name })}
        title={t('Take back from {{name}}', { name })}
        onClick={() => void run(() => window.electronAPI.secretary.revokeTakeover(conversationId))}
        className="flex size-5 items-center justify-center rounded-full hover:bg-primary/15 disabled:opacity-50"
      >
        <X className="size-3" />
      </button>
    </span>
  );
}
