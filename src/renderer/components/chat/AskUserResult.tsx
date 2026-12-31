import { Circle, CircleCheck } from 'lucide-react';
import { EnsoCard, EnsoStatusPill, type EnsoStatusTone } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { AskUserView } from '@/stores/sessions/timeline';

/** ask_user 行展开：当时的问题、全部选项，并标出用户的选择（自定义回答单独列在最后） */
export function AskUserResult({ ask, waiting }: { ask: AskUserView; waiting: boolean }) {
  const { t } = useI18n();
  const custom = ask.answer !== null && !ask.options.includes(ask.answer) ? ask.answer : null;
  const accent: EnsoStatusTone =
    waiting && ask.answer === null ? 'pending' : ask.autoSelected ? 'warning' : 'ok';
  return (
    <EnsoCard
      variant="rail"
      accent={accent}
      className="space-y-2 py-2.5 pr-3 pl-4 text-xs select-text"
    >
      <p className="whitespace-pre-wrap break-words text-[13px] font-medium leading-relaxed text-foreground">
        {ask.question}
      </p>
      {(ask.options.length > 0 || custom !== null) && (
        <ul className="space-y-1">
          {ask.options.map((option) => (
            <Choice key={option} selected={option === ask.answer} text={option} />
          ))}
          {custom !== null && (
            <Choice
              selected
              text={custom}
              label={ask.options.length > 0 && !ask.autoSelected ? t('Custom answer') : undefined}
            />
          )}
        </ul>
      )}
      {ask.autoSelected && (
        <EnsoStatusPill tone="warning" label={t('No answer in time; the default was selected')} />
      )}
      {waiting && ask.answer === null && (
        <EnsoStatusPill tone="pending" dot label={t('Waiting for your answer')} />
      )}
    </EnsoCard>
  );
}

function Choice({ selected, text, label }: { selected: boolean; text: string; label?: string }) {
  const { t } = useI18n();
  const Icon = selected ? CircleCheck : Circle;
  return (
    <li
      data-selected={selected || undefined}
      className={cn(
        'flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 leading-relaxed transition-colors',
        selected ? 'bg-primary/10 text-foreground' : 'text-muted-foreground'
      )}
    >
      <Icon
        className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', selected ? 'text-primary' : 'opacity-40')}
      />
      <span className="min-w-0 whitespace-pre-wrap break-words">
        {label && <span className="mr-1.5 text-muted-foreground">{label}</span>}
        {text}
      </span>
      {selected && <span className="sr-only">{t('Selected')}</span>}
    </li>
  );
}
