import { useEffect, useState } from "react";
import { displayWidth, truncateCells } from "../../lib/weather/format";
import { usePalette } from "../../theme/tokens";

const SPINNER_FRAMES = ["|", "/", "-", "\\"] as const;
const SPINNER_INTERVAL_MS = 120;

export function Spinner({ reducedMotion }: { reducedMotion?: boolean }) {
  const palette = usePalette();
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (reducedMotion) return;
    const timer = setInterval(() => {
      setFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, SPINNER_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [reducedMotion]);

  if (reducedMotion) return <text fg={palette.accent}>|</text>;

  return <text fg={palette.accent}>{SPINNER_FRAMES[frame] ?? "|"}</text>;
}

interface StatusAreaProps {
  loading: boolean;
  error: string | undefined;
  stale: boolean;
  deleteArm?: { label: string } | undefined;
  actionError?: string | undefined;
  width?: number | undefined;
  reducedMotion?: boolean;
}

export function deleteArmLine(label: string, width: number | undefined): string {
  const line = `press d again to delete ${label}`;
  const budget = width === undefined ? displayWidth(line) : Math.max(0, width - 1);
  return truncateCells(line, budget);
}

export function actionErrorLine(error: string, width: number | undefined): string {
  const budget = width === undefined ? displayWidth(error) : Math.max(0, width - 1);
  return truncateCells(error, budget);
}

export function errorBoxLine(text: string, width: number | undefined): string {
  const budget = width === undefined ? displayWidth(text) : Math.max(1, width - 3);
  return truncateCells(text, budget);
}

export function StatusArea({
  loading,
  error,
  stale,
  deleteArm,
  actionError,
  width,
  reducedMotion,
}: StatusAreaProps) {
  const palette = usePalette();

  if (deleteArm !== undefined) {
    return (
      <box flexDirection="row">
        <text fg={palette.warn}>{deleteArmLine(deleteArm.label, width)}</text>
      </box>
    );
  }

  if (actionError !== undefined) {
    return (
      <box flexDirection="row">
        <text fg={palette.danger}>{actionErrorLine(actionError, width)}</text>
      </box>
    );
  }

  if (loading) {
    return (
      <box flexDirection="row" gap={1}>
        <Spinner reducedMotion={reducedMotion} />
        <text fg={palette.accent}>syncing…</text>
      </box>
    );
  }

  if (error !== undefined) {
    return (
      <box border borderColor={palette.danger} flexDirection="column" gap={0} title="error">
        <text fg={palette.danger}>{errorBoxLine(error, width)}</text>
        <text fg={palette.fgDim}>{errorBoxLine("press r to retry", width)}</text>
      </box>
    );
  }

  if (stale) {
    return (
      <box flexDirection="row">
        <text fg={palette.warn}>showing cached data</text>
      </box>
    );
  }

  return null;
}
