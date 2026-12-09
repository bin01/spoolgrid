import { useCallback, useMemo, useState } from "react";
import { applyCollectionOverlay, emptyCollectionOverlay, type CollectionOverlay } from "../lib/optimistic";

/**
 * Optimistic edits for a server-backed list (customer accounts, API keys, saved templates).
 *
 * Each edit paints immediately and returns a `settle()` function. Call it when the request
 * finishes: after writing the real result into the base list on success (both land in one
 * render, so nothing flickers), or on failure to roll the edit back.
 */
export function useOptimisticCollection<T>(idOf: (item: T) => string) {
  const [overlay, setOverlay] = useState<CollectionOverlay<T>>(emptyCollectionOverlay);

  const insert = useCallback(
    (item: T) => {
      const id = idOf(item);
      setOverlay((o) => ({ ...o, inserts: [item, ...o.inserts] }));
      return () => setOverlay((o) => ({ ...o, inserts: o.inserts.filter((x) => idOf(x) !== id) }));
    },
    [idOf],
  );

  const patch = useCallback((id: string, change: Partial<T>) => {
    setOverlay((o) => ({ ...o, patches: new Map(o.patches).set(id, { ...o.patches.get(id), ...change }) }));
    return () =>
      setOverlay((o) => {
        const patches = new Map(o.patches);
        patches.delete(id);
        return { ...o, patches };
      });
  }, []);

  const remove = useCallback((id: string) => {
    setOverlay((o) => ({ ...o, removals: new Set(o.removals).add(id) }));
    return () =>
      setOverlay((o) => {
        const removals = new Set(o.removals);
        removals.delete(id);
        return { ...o, removals };
      });
  }, []);

  const view = useCallback((base: readonly T[]) => applyCollectionOverlay(base, overlay, idOf), [overlay, idOf]);
  const isPending = useCallback((id: string) => overlay.inserts.some((x) => idOf(x) === id) || overlay.patches.has(id), [overlay, idOf]);

  return useMemo(() => ({ view, insert, patch, remove, isPending }), [view, insert, patch, remove, isPending]);
}
