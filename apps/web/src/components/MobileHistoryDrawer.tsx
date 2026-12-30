import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Drawer } from 'vaul';
import { useOverlayHistory } from './overlay-history.js';

/**
 * Mobile history drawer on the Vaul primitive, split into a lazy chunk so
 * desktop viewports never download vaul.
 */
export function MobileHistoryDrawer({
  open,
  onClose,
  initialFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  useOverlayHistory('History', open, onClose);
  const previousRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    previousRef.current = document.activeElement as HTMLElement | null;
    return () => {
      const previous = previousRef.current;
      previousRef.current = null;
      try {
        previous?.focus?.();
      } catch {
        /* Focus return is best-effort. */
      }
    };
  }, [open]);
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      modal
      direction="left"
    >
      <Drawer.Portal>
        <Drawer.Overlay className="otis-drawer-scrim" />
        <Drawer.Content
          className="otis-drawer"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (initialFocus?.current) {
              event.preventDefault();
              initialFocus.current.focus();
            }
          }}
        >
          <Drawer.Title className="otis-visually-hidden">History</Drawer.Title>
          {children}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
