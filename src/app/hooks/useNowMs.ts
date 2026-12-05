import { useEffect, useState } from "react";
import { TICK_INTERVAL_MS } from "../tick";

export function useNowMs(propsNowMs?: number): number {
  const [tickMs, setTickMs] = useState(() => Date.now());
  useEffect(() => {
    if (propsNowMs !== undefined) return;
    const h = setInterval(() => setTickMs(Date.now()), TICK_INTERVAL_MS);
    (h as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(h);
  }, [propsNowMs]);
  return propsNowMs ?? tickMs;
}
