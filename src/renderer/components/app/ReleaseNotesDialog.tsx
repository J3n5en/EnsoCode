import type { UpdaterState, UpdateStatus } from '@shared/types/updater';
import { CHANNEL_METADATA_MISSING_TEXT } from '@shared/updater/checkError';
import { type ParsedReleaseNotes, parseGroupedReleaseNotes } from '@shared/updater/notesParse';
import { useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { markdownComponents } from '@/components/chat/Markdown';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import { ManualInstallActions } from './ManualInstallActions';
import { useRestartToUpdate } from './useRestartToUpdate';

const REMARK_PLUGINS = [remarkGfm];
// GitHub release 的 releaseNotes 是 HTML，先 raw 解析再按默认白名单清洗
const REHYPE_PLUGINS = [rehypeRaw, rehypeSanitize];

function ReleaseMarkdown({ children }: { children: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={markdownComponents}
    >
      {children}
    </ReactMarkdown>
  );
}

function GroupedReleaseNotes({ notes }: { notes: ParsedReleaseNotes }) {
  return (
    <div className="space-y-3">
      {notes.intro ? (
        <div className="text-sm">
          <ReleaseMarkdown>{notes.intro}</ReleaseMarkdown>
        </div>
      ) : null}
      {notes.groups.map((group, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: 组名可重复，顺序即身份，整份说明一起替换
          key={index}
        >
          <div className="flex items-baseline gap-1.5">
            <h3 className="text-sm font-medium">{group.name}</h3>
            <span className="text-xs text-muted-foreground">{group.items.length}</span>
          </div>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm [&_p]:my-0">
            {group.items.map((item, itemIndex) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: 条目可重复，顺序即身份
                key={itemIndex}
              >
                <ReleaseMarkdown>{item}</ReleaseMarkdown>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {notes.trailing ? (
        <div className="text-xs text-muted-foreground [&_p]:my-0">
          <ReleaseMarkdown>{notes.trailing}</ReleaseMarkdown>
        </div>
      ) : null}
    </div>
  );
}

/** 升级前查看更新日志：available 可下载，downloaded 可重启安装，其余只读 */
export function ReleaseNotesDialog({
  open,
  onOpenChange,
  status,
  canDownload = true,
  host,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: UpdateStatus | null;
  canDownload?: boolean;
  /** 宿主类型：远程连桌面宿主时重启更新先确认 */
  host?: UpdaterState['host'] | null;
}) {
  const { t } = useI18n();
  const restart = useRestartToUpdate(host);
  // downloading / error / checking 状态不带 info：沿用最近一次的版本信息，下载期间日志不清空
  const lastInfo = useRef(status?.info);
  if (status?.info) lastInfo.current = status.info;
  const info = lastInfo.current;
  const notes = info?.releaseNotes;
  const grouped = notes ? parseGroupedReleaseNotes(notes) : null;
  const progress =
    status?.status === 'downloading'
      ? t('Downloading update… {{percent}}%', {
          percent: Math.round(status.progress?.percent ?? 0),
        })
      : status?.status === 'error'
        ? status.errorKind === 'channel-metadata-missing'
          ? t(CHANNEL_METADATA_MISSING_TEXT)
          : status.error
            ? t('Update failed: {{error}}', { error: status.error })
            : t('Update check failed')
        : null;
  const action =
    status?.status === 'downloaded' ? (
      <Button
        size="sm"
        onClick={() => {
          // 先关对话框，避免和重启等待蒙版叠在一起
          onOpenChange(false);
          restart.request();
        }}
      >
        {t('Restart to update')}
      </Button>
    ) : status?.status === 'available' && status.manualInstall ? (
      <ManualInstallActions manualInstall={status.manualInstall} />
    ) : status?.status === 'available' && canDownload ? (
      <Button size="sm" onClick={() => void window.electronAPI.updater.downloadUpdate()}>
        {t('Download update')}
      </Button>
    ) : null;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        {/* 不自动聚焦正文：底部的 GitHub 链接会被默认 initialFocus 选中，把滚动区拉到底 */}
        <DialogPopup className="max-w-xl" initialFocus={false}>
          <DialogHeader>
            <DialogTitle>
              {t("What's new in {{version}}", { version: info?.version ?? '' })}
            </DialogTitle>
            {info?.releaseName && info.releaseName !== info.version && (
              <DialogDescription>{info.releaseName}</DialogDescription>
            )}
          </DialogHeader>
          <DialogPanel>
            {notes && grouped ? (
              <GroupedReleaseNotes notes={grouped} />
            ) : notes ? (
              <div className="text-sm">
                <ReleaseMarkdown>{notes}</ReleaseMarkdown>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('No release notes provided.')}</p>
            )}
            {info?.releaseUrl ? (
              <a
                href={info.releaseUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-3 block text-xs text-muted-foreground underline"
              >
                {t('View full release notes on GitHub')}
              </a>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {progress && (
              <p className="mr-auto self-center text-xs text-muted-foreground">{progress}</p>
            )}
            <DialogClose render={<Button variant="outline" size="sm" />}>{t('Later')}</DialogClose>
            {action}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {restart.confirm}
    </>
  );
}
