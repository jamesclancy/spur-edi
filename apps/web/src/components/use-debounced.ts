'use client';
import { useEffect, useState } from 'react';

export const DEBOUNCE_MS = 200;

/** The value once it has stopped changing for DEBOUNCE_MS. */
export function useDebounced<T>(value: T): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}
