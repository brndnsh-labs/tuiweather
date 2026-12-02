import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import type { TuiConfig } from "../lib/config/schema";
import { resolveTerminalAppearance } from "../theme/detect";
import { AppearanceApp } from "./AppearanceApp";
import { appStore } from "./store";

export async function launchTui(
  initialSlug: string | undefined,
  ink: TuiConfig["ink"],
): Promise<void> {
  const renderer = await createCliRenderer({ exitOnCtrlC: true });
  renderer.on("destroy", () => {
    appStore.getState().dispose();
    try {
      renderer.setTerminalTitle("");
    } catch {}
  });
  const appearancePromise = resolveTerminalAppearance(ink, renderer);
  createRoot(renderer).render(
    <AppearanceApp
      initialSlug={initialSlug}
      appearancePromise={appearancePromise}
      followPalette={ink === "auto"}
    />,
  );
  void appearancePromise.catch(() => undefined);
}
