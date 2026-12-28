import { existingCoworkerNames, generateCoworkerName } from '@shared/coworkerName';
import { projectDisplayName } from '@shared/projectName';
import { BUILTIN_AGENT_TYPES } from '@shared/types/assets';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n } from '@/i18n';
import { Z_INDEX } from '@/lib/z-index';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';

/** 手动雇佣弹窗：名字自动预填且可改 + agent 类型；主 agent 经 worker 通知感知新同事 */
export function HireCoworkerDialog({
  parentId,
  onClose,
}: {
  parentId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const conversations = useSessionsStore((state) => state.conversations);
  const parent = conversations[parentId];
  const agentTypes = useSettingsStore((state) => state.agentTypes);
  const disabledBuiltins = useSettingsStore((state) => state.disabledBuiltinAgentTypes);
  const projects = useSettingsStore((state) => state.projects);
  const project = projects.find((entry) => entry.id === parent?.projectId);
  const description = parent?.title ?? '';
  const projectName = project ? projectDisplayName(project) : undefined;
  const existingNames = existingCoworkerNames(conversations, parentId);
  const defaultName = (selectedAgentType?: string) =>
    generateCoworkerName({
      description,
      projectName,
      agentType: selectedAgentType,
      existingNames,
    });
  const [name, setName] = React.useState(() => defaultName());
  const [agentType, setAgentType] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const submittingRef = React.useRef(false);
  // 与 main 下发口径一致：内置(过滤已关闭)+ 自定义(同名覆盖内置，trim+小写同口径)
  const customNames = new Set(agentTypes.map((entry) => entry.name.trim().toLowerCase()));
  const typeNames = [
    ...BUILTIN_AGENT_TYPES.filter(
      (type) => !disabledBuiltins.includes(type.name) && !customNames.has(type.name)
    ).map((type) => type.name),
    ...agentTypes.map((entry) => entry.name),
  ];
  const typeItems = [
    { value: '', label: 'general' },
    ...typeNames.map((typeName) => ({ value: typeName, label: typeName })),
  ];

  const hire = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const resolvedName = name.trim() || defaultName(agentType || undefined);
      const failed = await useSessionsStore
        .getState()
        .hireCoworker(parentId, resolvedName, agentType || undefined);
      if (failed) setError(failed);
      else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('Hire coworker')}</DialogTitle>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <Field>
            <FieldLabel>{t('Name (slug)')}</FieldLabel>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={defaultName(agentType || undefined)}
              autoFocus
            />
          </Field>
          <Field>
            <FieldLabel>{t('Agent type')}</FieldLabel>
            <Select
              items={typeItems}
              value={agentType}
              onValueChange={(value) => setAgentType(value ?? '')}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup zIndex={Z_INDEX.DROPDOWN_IN_MODAL}>
                {typeItems.map((item) => (
                  <SelectItem key={item.value || 'general'} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          {error && <p className="text-destructive text-xs">{error}</p>}
          <div className="h-1" />
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button onClick={() => void hire()} disabled={submitting}>
            {t('Hire')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
