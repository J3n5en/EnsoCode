import type { RemoteScreenSource } from '@shared/computer/remoteScreen';
import type { TFunction } from '@/i18n';

/** 主机给显示器起的是固定英文名 `Display N (Primary)`，按界面语言重排；其它名字原样显示 */
export function screenSourceLabel(source: RemoteScreenSource, t: TFunction): string {
  if (source.kind !== 'display') return source.name;
  const index = /^Display (\d+)(?: \(Primary\))?$/.exec(source.name)?.[1];
  if (!index) return source.name;
  return source.primary
    ? t('Display {{index}} (Primary)', { index })
    : t('Display {{index}}', { index });
}
