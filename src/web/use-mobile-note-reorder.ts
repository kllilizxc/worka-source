import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createMobileOrderQueue, installMobileNoteReorder } from './mobile-note-reorder';
import { useNoteFrontendGeometry } from './NoteFrontendHost';
import { ui } from './ui-copy';

export function useMobileNoteReorder(world: RefObject<HTMLDivElement | null>, ids: readonly string[], saved: readonly string[] | undefined, save?: (noteId: string, beforeId: string | null) => Promise<readonly string[]>) {
  const geometry = useNoteFrontendGeometry();
  const [announcement, announce] = useState('');
  const current = useRef({ ids, saved, save }); current.current = { ids, saved, save };
  const controller = useRef<ReturnType<typeof installMobileNoteReorder> | null>(null);
  const queue = useRef<ReturnType<typeof createMobileOrderQueue> | null>(null);
  const signature = JSON.stringify(ids);
  const enabled = Boolean(save);
  useLayoutEffect(() => {
    if (!world.current || !enabled) return;
    let mounted = true;
    const order = createMobileOrderQueue({
      save: move => current.current.save!(move.noteId, move.beforeId),
      changed: () => { if (mounted) controller.current?.sync(); },
      failed: () => { if (mounted) announce(ui('顺序未保存，已恢复')); },
    });
    order.sync(current.current.ids, current.current.saved ?? []);
    queue.current = order;
    controller.current = installMobileNoteReorder(world.current, {
      order: order.order,
      move(noteId, beforeId) {
        void order.move({ noteId, beforeId });
        announce(ui('已移到第 {p0} 位', { p0: order.order().indexOf(noteId) + 1 }));
      },
      layout: noteIds => { for (const id of noteIds) geometry?.committed(id); },
    });
    return () => { mounted = false; controller.current?.dispose(); controller.current = null; queue.current = null; };
  }, [world, enabled, geometry]);
  useLayoutEffect(() => { queue.current?.sync(current.current.ids, current.current.saved ?? []); }, [signature, saved]);
  return announcement;
}
