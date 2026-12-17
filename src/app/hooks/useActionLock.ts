import { useCallback, useRef, useState } from 'react';

/**
 * Prevents double or triple clicks on single-action buttons (forms, submits, etc.).
 *
 * Why both useRef and useState?
 * - useRef flips synchronously on the very first click, blocking rapid clicks
 *   that happen before React finishes re-rendering.
 * - useState triggers a re-render so the button can show a spinner and `disabled`.
 */
export function useAsyncLock() {
  const inFlightRef = useRef(false);
  const [isLocked, setIsLocked] = useState(false);

  const run = useCallback(async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    // Synchronous gate: reject extra clicks within the same render frame
    if (inFlightRef.current) return undefined;

    inFlightRef.current = true;
    setIsLocked(true);
    try {
      return await fn();
    } finally {
      // Always release lock even if the request throws
      inFlightRef.current = false;
      setIsLocked(false);
    }
  }, []);

  return { isLocked, run };
}

/**
 * Prevents double or triple clicks on per-item buttons in lists (e.g. Save, Import, Delete),
 * keyed by item ID so clicking Item A does not block clicking Item B.
 */
export function useKeyedLock<K extends string | number = string>() {
  const activeKeysRef = useRef<Set<K>>(new Set());
  const [activeKeys, setActiveKeys] = useState<Set<K>>(() => new Set());

  const run = useCallback(async <T>(key: K, fn: () => Promise<T>): Promise<T | undefined> => {
    // Synchronous gate per key: ignore rapid repeat clicks on the same item
    if (activeKeysRef.current.has(key)) return undefined;

    activeKeysRef.current.add(key);
    setActiveKeys(new Set(activeKeysRef.current));
    try {
      return await fn();
    } finally {
      activeKeysRef.current.delete(key);
      setActiveKeys(new Set(activeKeysRef.current));
    }
  }, []);

  const isLocked = useCallback((key: K) => activeKeys.has(key), [activeKeys]);

  return {
    isLocked,
    isAnyLocked: activeKeys.size > 0,
    run,
  };
}
