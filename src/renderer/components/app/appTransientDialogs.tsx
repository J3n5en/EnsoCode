import { lazy, type ReactNode, Suspense, useState } from 'react';

const WorkspaceSearchDialog = lazy(() =>
  import('@/components/search/WorkspaceSearchDialog').then((m) => ({
    default: m.WorkspaceSearchDialog,
  }))
);
const SessionPeekDialog = lazy(() =>
  import('@/components/secretary/SessionPeekDialog').then((m) => ({
    default: m.SessionPeekDialog,
  }))
);
const PairNodeDialog = lazy(() =>
  import('@/components/nodes/PairNodeDialog').then((m) => ({ default: m.PairNodeDialog }))
);
const YearInReviewDialog = lazy(() =>
  import('@/components/yearInReview/YearInReviewDialog').then((m) => ({
    default: m.YearInReviewDialog,
  }))
);

/** 第一次打开之后留在树上，关闭时只把 open 变成 false，Base UI 才能播退出动画。 */
function MountAfterOpen({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  if (open && !opened) setOpened(true);
  if (!opened) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}

/**
 * 搜索、会话预览、配对三个对话框。首次打开前不加载对应 chunk。
 * 打开过后保持挂载，让 Base UI 能播关闭动画。
 */
export function AppTransientDialogs({
  searchOpen,
  onSearchOpenChange,
  sessionPeekOpen,
  pairDialogOpen,
  onPairOpenChange,
  yearInReviewOpen = false,
}: {
  searchOpen: boolean;
  onSearchOpenChange: (open: boolean) => void;
  sessionPeekOpen: boolean;
  pairDialogOpen: boolean;
  onPairOpenChange: (open: boolean) => void;
  yearInReviewOpen?: boolean;
}) {
  return (
    <>
      <MountAfterOpen open={searchOpen}>
        <WorkspaceSearchDialog open={searchOpen} onOpenChange={onSearchOpenChange} />
      </MountAfterOpen>
      <MountAfterOpen open={sessionPeekOpen}>
        <SessionPeekDialog />
      </MountAfterOpen>
      <MountAfterOpen open={pairDialogOpen}>
        <PairNodeDialog open={pairDialogOpen} onOpenChange={onPairOpenChange} />
      </MountAfterOpen>
      <MountAfterOpen open={yearInReviewOpen}>
        <YearInReviewDialog />
      </MountAfterOpen>
    </>
  );
}
