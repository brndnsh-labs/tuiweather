import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { App, estimateMainContentRows, MAIN_CHROME_ROWS } from "../../src/app/App";
import { createStoreInstance, type ForecastFetcher, type WeatherStore } from "../../src/app/store";
import { normalizeForecast } from "../../src/lib/providers/openmeteo/normalize";
import { forecastResponseSchema } from "../../src/lib/providers/openmeteo/schemas";
import type { DailyPoint, NormalizedForecast } from "../../src/lib/weather/types";
import portlandFixture from "../fixtures/openmeteo/portland.json";
import { stubNullAirQualityFetcher } from "../helpers";

const NOW = "2026-09-02T12:45:00.000Z";
const ALL_PANELS = { nowcast: true, details: true, hourly: true, daily: true };

const CONFIG_TOML = `schema_version = 4
units = "imperial"
refresh_minutes = 10
theme = "night"
default_location = "portland"

[[locations]]
slug = "portland"
label = "Portland"
latitude = 45.5202
longitude = -122.6765

[panels]
nowcast = true
details = true
hourly = true
daily = true
`;

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function fixtureForecast(): NormalizedForecast {
  const parsed = forecastResponseSchema.parse(portlandFixture);
  return { ...normalizeForecast(parsed), fetchedAtUtc: NOW };
}

function rolloverForecast(
  yesterdayOverrides: Partial<DailyPoint>,
  todayOverrides: Partial<DailyPoint> = {},
): NormalizedForecast {
  const base = fixtureForecast();
  const todayBase = base.daily[0];
  if (!todayBase) throw new Error("portland fixture requires a daily entry");
  const yesterday: DailyPoint = {
    ...todayBase,
    dateLocal: "2026-09-01",
    ...yesterdayOverrides,
  };
  const today: DailyPoint = {
    ...todayBase,
    ...todayOverrides,
  };
  return {
    ...base,
    daily: [yesterday, today, ...base.daily.slice(1)],
  };
}

async function makeStore(forecast: NormalizedForecast): Promise<WeatherStore> {
  const dir = await mkdtemp(join(tmpdir(), "tuiweather-today-date-"));
  tmpDirs.push(dir);
  const configPath = join(dir, "config.toml");
  await writeFile(configPath, CONFIG_TOML, "utf8");
  const fetcher: ForecastFetcher = () => Promise.resolve({ forecast, stale: false });
  return createStoreInstance({
    configPath,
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

async function renderAppFrame(
  forecast: NormalizedForecast,
  width = 80,
  height = 40,
): Promise<string> {
  const store = await makeStore(forecast);
  const setup = await testRender(<App store={store} nowMs={Date.parse(NOW)} nowUtc={NOW} />, {
    width,
    height,
  });
  try {
    await setup.flush();
    return await waitUntilFrame(
      setup,
      (frame) => frame.includes("CURRENT CONDITIONS") && !frame.includes("syncing…"),
    );
  } finally {
    await setup.renderer.destroy();
  }
}

describe("today DailyPoint resolution across midnight rollover", () => {
  test("estimateMainContentRows counts DaylightBar from today rather than yesterday at daily[0]", () => {
    const withTodaySun = rolloverForecast({ sunriseUtc: null, sunsetUtc: null });
    const withOnlyYesterdaySun = rolloverForecast({}, { sunriseUtc: null, sunsetUtc: null });

    const rowsWithTodaySun = estimateMainContentRows({
      tier: "md",
      width: 76,
      forecast: withTodaySun,
      panels: ALL_PANELS,
      nowUtc: NOW,
    });
    const rowsWithoutTodaySun = estimateMainContentRows({
      tier: "md",
      width: 76,
      forecast: withOnlyYesterdaySun,
      panels: ALL_PANELS,
      nowUtc: NOW,
    });

    expect(rowsWithTodaySun).toBe(29);
    expect(rowsWithoutTodaySun).toBe(28);
  });

  test("DaylightBar and DetailsGrid show today's sunrise/sunset instead of yesterday's daily[0]", async () => {
    const forecast = rolloverForecast({
      sunriseUtc: "2026-09-01T10:11:00.000Z",
      sunsetUtc: "2026-09-01T21:22:00.000Z",
    });

    const frame = await renderAppFrame(forecast);
    expect(frame).toContain("sunrise  6:33 AM");
    expect(frame).toContain("sunset   7:46 PM");
    expect(frame).toContain("↑ 6:33 AM");
    expect(frame).toContain("↓ 7:46 PM");
    expect(frame).not.toContain("3:11 AM");
    expect(frame).not.toContain("2:22 PM");
  }, 15_000);

  test("App omits DaylightBar and overflow hint when today lacks sun times even if daily[0] has them", async () => {
    const withTodaySun = rolloverForecast({ sunriseUtc: null, sunsetUtc: null });
    const withOnlyYesterdaySun = rolloverForecast(
      {
        sunriseUtc: "2026-09-01T10:11:00.000Z",
        sunsetUtc: "2026-09-01T21:22:00.000Z",
      },
      { sunriseUtc: null, sunsetUtc: null },
    );

    const overflowHeight = 28 + MAIN_CHROME_ROWS;
    const todaySunFrame = await renderAppFrame(withTodaySun, 80, overflowHeight);
    expect(todaySunFrame).toContain("↓ more");
    expect(todaySunFrame).toContain("↑ 6:33 AM");

    const noTodaySunFrame = await renderAppFrame(withOnlyYesterdaySun, 80, overflowHeight);
    expect(noTodaySunFrame).toContain("sunrise  --");
    expect(noTodaySunFrame).toContain("sunset   --");
    expect(noTodaySunFrame).not.toContain("3:11 AM");
    expect(noTodaySunFrame).not.toContain("2:22 PM");
    expect(noTodaySunFrame).not.toContain("↓ more");
  }, 15_000);
});
