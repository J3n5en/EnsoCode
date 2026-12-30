import type { ArtifactPageParam, ArtifactParamValue } from '@shared/artifactParams';
import { RotateCcw, Save } from 'lucide-react';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n } from '@/i18n';

export function ArtifactParamsPanel({
  params,
  values,
  dirty,
  saving,
  readOnly,
  onChange,
  onReset,
  onSave,
}: {
  params: readonly ArtifactPageParam[];
  values: Readonly<Record<string, ArtifactParamValue>>;
  dirty: boolean;
  saving: boolean;
  readOnly?: boolean;
  onChange: (name: string, value: ArtifactParamValue) => void;
  onReset: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  if (params.length === 0) return null;

  return (
    <div className="border-b border-border bg-muted/30 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{t('Parameters')}</span>
        <div className="flex items-center gap-1.5">
          {dirty && (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <RotateCcw className="h-3 w-3" />
              {t('Reset')}
            </button>
          )}
          {dirty && !readOnly && (
            <button
              type="button"
              disabled={saving}
              onClick={onSave}
              className="inline-flex items-center gap-1 rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <Save className="h-3 w-3" />
              {saving ? t('Saving…') : t('Save as new version')}
            </button>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {params.map((param) => {
          const current = values[param.name] ?? param.value;
          return (
            <div
              key={param.name}
              className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-card px-2.5 py-1.5 text-xs"
            >
              <span className="truncate text-muted-foreground" title={param.label}>
                {param.label}
              </span>
              {param.type === 'color' && (
                <label className="flex items-center gap-1.5">
                  <input
                    type="color"
                    value={String(current)}
                    onChange={(e) => onChange(param.name, e.target.value)}
                    className="h-5 w-7 cursor-pointer rounded border border-border bg-transparent p-0"
                  />
                  <span className="font-mono text-[11px] text-foreground">{String(current)}</span>
                </label>
              )}
              {param.type === 'number' && (
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={param.min}
                    max={param.max}
                    step={param.step}
                    value={Number(current)}
                    onChange={(e) => onChange(param.name, Number(e.target.value))}
                    className="w-24 accent-primary"
                  />
                  <span className="w-12 text-right font-mono text-[11px] tabular-nums">
                    {String(current)}
                    {param.unit}
                  </span>
                </div>
              )}
              {param.type === 'boolean' && (
                <input
                  type="checkbox"
                  checked={Boolean(current)}
                  onChange={(e) => onChange(param.name, e.target.checked)}
                  className="h-3.5 w-3.5 accent-primary"
                />
              )}
              {param.type === 'choice' && (
                <Select
                  items={Object.fromEntries(param.options.map((opt) => [opt, opt]))}
                  value={String(current)}
                  onValueChange={(next) => {
                    if (typeof next === 'string') onChange(param.name, next);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="h-6 min-h-6 w-auto min-w-20 px-1.5 text-[11px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {param.options.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {opt}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              {param.type === 'text' && (
                <input
                  type="text"
                  value={String(current)}
                  onChange={(e) => onChange(param.name, e.target.value)}
                  className="w-28 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
