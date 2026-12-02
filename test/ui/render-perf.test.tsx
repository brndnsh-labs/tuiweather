import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { useState } from "react";
import { App } from "../../src/app/App";
import { Sidebar } from "../../src/app/components/Sidebar";
import { createStoreInstance, type ForecastFetcher, type WeatherStore } from "../../src/app/store";
import * as dailyListModule from "../../src/features/daily/DailyList";
import { resolveDisplayPrefs } from "../../src/lib/config/schema";
import * as conditionDisplayModule from "../../src/lib/weather/condition-display";
import * as formatModule from "../../src/lib/weather/format";
import type { CurrentObs, DailyPoint, NormalizedForecast } from "../../src/lib/weather/types";
import * as paletteModule from "../../src/theme/palette";
import { ThemeContext } from "../../src/theme/tokens";
import { useViewport } from "../../src/viewport/useViewport";
import { stubNullAirQualityFetcher } from "../helpers";

const NOW = "2026-08-24T19:00:00.000Z";

const CONFIG_TOML = `schema_version = 3
units = "imperial"
refresh_minutes = 10
theme = "night"
default_location = "portland"
provider = "openmeteo"
daily_days = 7
hourly_hours = 24

[panels]
nowcast = true
details = true
hourly = true
daily = true

[[locations]]
slug = "portland"
label = "Portland"
latitude = 45.5202
longitude = -122.6765

[[locations]]
slug = "london"
label = "London"
latitude = 51.5072
longitude = -0.1276

[[locations]]
slug = "tokyo"
label = "Tokyo"
latitude = 35.68
longitude = 139.69
`;

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeDaily(): DailyPoint[] {
  return Array.from({ length: 7 }, (_, i) => ({
    dateLocal: `2026-08-${String(24 + i).padStart(2, "0")}`,
    condition: "clear" as const,
    tempMinC: 12 + i,
    tempMaxC: 24 + i,
    precipSumMm: 0,
    precipProbabilityMaxPct: 10,
    sunriseUtc: `2026-08-${String(24 + i).padStart(2, "0")}T13:15:00.000Z`,
    sunsetUtc: `2026-08-${String(24 + i).padStart(2, "0")}T03:00:00.000Z`,
    windSpeedMaxKmh: 12,
  }));
}

function makeForecast(): NormalizedForecast {
  const current: CurrentObs = {
    timeUtc: NOW,
    temperatureC: 20,
    apparentC: 19,
    humidityPct: 50,
    condition: "clear",
    windSpeedKmh: 8,
    windDirectionDeg: 200,
    windGustKmh: null,
    pressureHpa: 1015,
    dewPointC: 9,
    visibilityM: 16000,
    uvIndex: 4,
    isDay: true,
  };
  return {
    providerId: "stub",
    location: { latitude: 45.5202, longitude: -122.6765 },
    timezone: "America/Los_Angeles",
    utcOffsetSeconds: -7 * 3600,
    fetchedAtUtc: NOW,
    hasMinutePrecip: true,
    current,
    minutely15: [],
    hourly: [],
    daily: makeDaily(),
  };
}

async function makeStore(forecast = makeForecast()): Promise<WeatherStore> {
  const dir = await mkdtemp(join(tmpdir(), "tuiweather-render-perf-"));
  tmpDirs.push(dir);
  const path = join(dir, "config.toml");
  await writeFile(path, CONFIG_TOML, "utf8");
  const fetcher: ForecastFetcher = () => Promise.resolve({ forecast, stale: false });
  return createStoreInstance({
    configPath: path,
    fetchForecast: fetcher,
    fetchAirQuality: stubNullAirQualityFetcher,
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilFrame(
  setup: Awaited<ReturnType<typeof testRender>>,
  predicate: (frame: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let frame = "";
  while (Date.now() < deadline) {
    try {
      frame = setup.captureCharFrame();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("OutputBusy")) throw error;
      await sleep(15);
      await setup.flush().catch(() => undefined);
      continue;
    }
    if (predicate(frame)) return frame;
    await sleep(15);
    await setup.flush().catch(() => undefined);
  }
  throw new Error(`waitUntilFrame timed out; last frame:\n${frame}`);
}

describe("render performance regressions (#245)", () => {
  test("between-tick j/k sidebar focus does not re-render MainContent and keeps Hero/DetailsGrid memoized", async () => {
    const store = await makeStore();
    const mainSpy = spyOn(dailyListModule, "dailySectionLabel");
    const heroSpy = spyOn(conditionDisplayModule, "conditionLabel");
    const detailsSpy = spyOn(formatModule, "uvLabel");

    const setup = await testRender(<App store={store} />, { width: 120, height: 30 });
    try {
      await setup.flush();
      await waitUntilFrame(
        setup,
        (f) => f.includes("Portland") && f.includes("7 day") && f.includes("CURRENT CONDITIONS"),
      );

      const baselineMain = mainSpy.mock.calls.length;
      const baselineHero = heroSpy.mock.calls.length;
      const baselineDetails = detailsSpy.mock.calls.length;
      expect(baselineMain).toBeGreaterThan(0);
      expect(baselineHero).toBeGreaterThan(0);
      expect(baselineDetails).toBeGreaterThan(0);

      // Sleep across millisecond boundaries so an un-memoized Date.now() would produce a new nowUtc.
      await sleep(10);
      await setup.mockInput.pressKeys(["j"]);
      await waitUntilFrame(setup, (f) => f.includes("▸ Portland"));

      await sleep(10);
      await setup.mockInput.pressKeys(["k"]);
      await waitUntilFrame(setup, (f) => f.includes("▸ Tokyo"));

      expect(mainSpy.mock.calls.length).toBe(baselineMain);
      expect(heroSpy.mock.calls.length).toBe(baselineHero);
      expect(detailsSpy.mock.calls.length).toBe(baselineDetails);

      // Non-vacuity: moving day cursor re-renders MainContent, while memoized instrumentPalette
      // keeps Hero and DetailsGrid skipped.
      await setup.mockInput.pressArrow("right");
      await waitUntilFrame(setup, () => mainSpy.mock.calls.length > baselineMain);
      expect(mainSpy.mock.calls.length).toBe(baselineMain + 1);
      expect(heroSpy.mock.calls.length).toBe(baselineHero);
      expect(detailsSpy.mock.calls.length).toBe(baselineDetails);
    } finally {
      mainSpy.mockRestore();
      heroSpy.mockRestore();
      detailsSpy.mockRestore();
      await setup.renderer.destroy();
    }
  });

  test("Sidebar memoizes panelPalette across re-renders when base palette is stable", async () => {
    const forecast = makeForecast();
    const store = await makeStore(forecast);
    await store.getState().init();
    const config = store.getState().config;
    const prefs = resolveDisplayPrefs(config);
    const basePalette = paletteModule.buildPalette("night", true, "dark", null);
    const paletteSpy = spyOn(paletteModule, "panelPalette");

    let setNowUtc: (utc: string) => void = () => {};
    function SidebarHarness() {
      const [nowUtc, setNowUtcState] = useState(NOW);
      setNowUtc = setNowUtcState;
      return (
        <ThemeContext value={basePalette}>
          <Sidebar
            store={store}
            focusedSlug={null}
            prefs={prefs}
            forecast={forecast}
            nowUtc={nowUtc}
            panels={config.panels}
            height={30}
            viewportWidth={120}
          />
        </ThemeContext>
      );
    }

    const setup = await testRender(<SidebarHarness />, { width: 30, height: 30 });
    try {
      await setup.flush();
      await waitUntilFrame(setup, (f) => f.includes("Portland"));
      const baselinePaletteCalls = paletteSpy.mock.calls.length;
      expect(baselinePaletteCalls).toBeGreaterThan(0);

      for (let i = 1; i <= 3; i++) {
        setNowUtc(`2026-08-24T19:0${i}:00.000Z`);
        await sleep(15);
        await setup.flush().catch(() => undefined);
      }

      expect(paletteSpy.mock.calls.length).toBe(baselinePaletteCalls);
    } finally {
      paletteSpy.mockRestore();
      await setup.renderer.destroy();
    }
  });

  test("useViewport debounces rapid resize burst via useOnResize into a single React re-render", async () => {
    let renders = 0;
    function ViewportProbe() {
      renders++;
      const view = useViewport(120);
      return <text>{`${view.width}x${view.height}:${view.tier}`}</text>;
    }

    const setup = await testRender(<ViewportProbe />, { width: 120, height: 30 });
    try {
      await setup.flush();
      await waitUntilFrame(setup, (f) => f.includes("120x30:lg"));
      const baselineRenders = renders;
      expect(baselineRenders).toBe(1);

      for (let i = 0; i < 10; i++) {
        setup.resize(110 - i * 2, 24 + (i % 3));
        if (i < 9) await sleep(4);
      }

      expect(renders).toBe(baselineRenders);
      await setup.flush().catch(() => undefined);
      expect(renders).toBe(baselineRenders);

      const settledFrame = await waitUntilFrame(setup, (f) => f.includes("92x24:md"));
      expect(settledFrame).toContain("92x24:md");
      await sleep(30);
      await setup.flush().catch(() => undefined);
      expect(renders).toBe(baselineRenders + 1);

      // A subsequent burst returning to the already-applied size produces 0 extra re-renders.
      setup.resize(80, 22);
      await sleep(10);
      setup.resize(92, 24);
      await sleep(160);
      await setup.flush().catch(() => undefined);
      expect(renders).toBe(baselineRenders + 1);
    } finally {
      await setup.renderer.destroy();
    }
  }, 30_000);
});
