import {
  isZoomBannerVisible,
  readDismissedZoomPercent,
  ZOOM_BANNER_DISMISSED_KEY,
} from '@shared/zoomBanner';
import { AnimatePresence, motion } from 'framer-motion';
import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { formatBinding } from '@/lib/keybindings';
import { heightVariants, heightVariantsReduced, usePrefersReducedMotion } from '@/lib/motion';

function currentZoomPercent(): number {
  return window.electronAPI.window.getZoomPercent();
}

export function ZoomBanner() {
  const { t } = useI18n();
  const reduceMotion = usePrefersReducedMotion();
  const [percent, setPercent] = useState(currentZoomPercent);
  const [dismissedPercent, setDismissedPercent] = useState<number | null>(() =>
    readDismissedZoomPercent(localStorage.getItem(ZOOM_BANNER_DISMISSED_KEY))
  );
  const mountedRef = useRef(true);
  const resettingRef = useRef(false);
  const dismissSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const onResize = () => setPercent(currentZoomPercent());
    window.addEventListener('resize', onResize);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const visible = isZoomBannerVisible(percent, dismissedPercent);

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          key="zoom-banner"
          variants={reduceMotion ? heightVariantsReduced : heightVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          className="overflow-hidden"
        >
          <div className="border-b border-blue-500/20 bg-background">
            <div className="flex items-center gap-2 bg-blue-500/8 px-4 py-1.5 text-xs">
              <span className="min-w-0 flex-1">
                {t('Interface is zoomed to {{percent}}% · {{shortcut}}', {
                  percent,
                  shortcut: formatBinding('mod+0'),
                })}
              </span>
              <button
                type="button"
                onClick={async () => {
                  if (resettingRef.current) return;
                  resettingRef.current = true;
                  const dismissSeq = dismissSeqRef.current;
                  try {
                    await window.electronAPI.window.resetZoom();
                  } catch {
                    return;
                  } finally {
                    resettingRef.current = false;
                  }
                  if (!mountedRef.current) return;
                  const nextPercent = currentZoomPercent();
                  setPercent(nextPercent);
                  if (dismissSeqRef.current === dismissSeq || nextPercent === 100) {
                    localStorage.removeItem(ZOOM_BANNER_DISMISSED_KEY);
                    setDismissedPercent(null);
                  }
                }}
                className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90"
              >
                {t('Restore 100%')}
              </button>
              <button
                type="button"
                onClick={() => {
                  dismissSeqRef.current += 1;
                  localStorage.setItem(ZOOM_BANNER_DISMISSED_KEY, String(percent));
                  setDismissedPercent(percent);
                }}
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                title={t('Close')}
                aria-label={t('Close')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
