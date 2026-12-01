import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { App, estimateMainContentRows, MAIN_CHROME_ROWS } from "../../src/app/App";
import { createStoreInstance, type ForecastFetcher, type WeatherStore } from "../../src/app/store";
import { normalizeForecast } from "../../src/lib/providers/openmeteo/normalize";
import { forecastResponseSchema } from "../../src/lib/providers/openmeteo/schemas";
import { displayWidth } from "../../src/lib/weather/format";
import type { NormalizedForecast } from "../../src/lib/weather/types";
import portlandFixture from "../fixtures/openmeteo/portland.json";
import { stubNullAirQualityFetcher } from "../helpers";

const NOW = "2026-09-02T12:45:00.000Z";

function configToml(panels: {
  nowcast?: boolean;
  details?: boolean;
  hourly?: boolean;
  daily?: boolean;
}): string {
  const flag = (name: string, value: boolean | undefined): string =>
    `${name} = ${value === false ? "false" : "true"}`;
  return `schema_version = 1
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
${flag("nowcast", panels.nowcast)}
${flag("details", panels.details)}
${flag("hourly", panels.hourly)}
${flag("daily", panels.daily)}
`;
}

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

async function makeStore(toml: string, forecast: NormalizedForecast): Promise<WeatherStore> {
  const dir = await mkdtemp(join(tmpdir(), "tuiweather-panels-test-"));
  tmpDirs.push(dir);
  await writeFile(join(dir, "config.toml"), toml, "utf8");
  const fetcher: ForecastFetcher = () => Promise.resolve({ forecast, stale: false });
  return createStoreInstance({
    configPath: join(dir, "config.toml"),
    fetchForecast: fetcher,
    fetchAirQuality: stubNullAirQualityFetcher,
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function frameFor(
  toml: string,
  forecast: NormalizedForecast = fixtureForecast(),
  width = 80,
  height = 24,
): Promise<string> {
  const store = await makeStore(toml, forecast);
  const setup = await testRender(<App store={store} nowMs={Date.parse(NOW)} nowUtc={NOW} />, {
    width,
    height,
  });
  try {
    await setup.flush();
    let frame = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      frame = setup.captureCharFrame();
      if (frame.includes("Portland")) break;
      await sleep(15);
      await setup.flush().catch(() => undefined);
    }
    return frame;
  } finally {
    await setup.renderer.destroy();
  }
}

describe("main overflow estimate", () => {
  const ALL_PANELS = { nowcast: true, details: true, hourly: true, daily: true };

  test("md fixture content exceeds an 80x24 viewport once chrome is added", () => {
    const rows = estimateMainContentRows({
      tier: "md",
      width: 76,
      forecast: fixtureForecast(),
      panels: ALL_PANELS,
      nowUtc: NOW,
    });
    expect(rows).toBe(29);
    expect((rows ?? 0) + MAIN_CHROME_ROWS).toBeGreaterThan(24);
  });

  test("tier shapes change the estimate deterministically", () => {
    const forecast = fixtureForecast();
    const base = { width: 90, forecast, panels: ALL_PANELS, nowUtc: NOW };
    expect(estimateMainContentRows({ ...base, tier: "lg" })).toBe(29);
    expect(estimateMainContentRows({ ...base, tier: "sm" })).toBe(22);
    expect(estimateMainContentRows({ ...base, tier: "xs" })).toBeNull();
  });
});

describe("overflow hint", () => {
  test("the complete hourly chart including its clock labels fits above the 80x24 fold", async () => {
    const frame = await frameFor(configToml({}));
    expect(frame).toContain("CURRENT CONDITIONS");
    expect(frame).toContain("rain ");
    const rows = frame.split("\n");
    const times = rows.findIndex((row) => row.includes("6a") && row.includes("3a"));
    const hint = rows.findIndex((row) => row.includes("↓ more"));
    expect(times).toBeGreaterThan(0);
    expect(times).toBeLessThan(hint);
  });

  test("short md frame surfaces the bottom-right hint", async () => {
    const frame = await frameFor(configToml({}));
    expect(frame).toContain("↓ more");
  });

  test("very short frame still surfaces the hint", async () => {
    const frame = await frameFor(configToml({}), fixtureForecast(), 80, 12);
    expect(frame).toContain("↓ more");
  });

  test("tall frame hides the hint once content fits", async () => {
    const frame = await frameFor(configToml({}), fixtureForecast(), 80, 60);
    expect(frame).not.toContain("↓ more");
  });
});

describe("panels config toggles", () => {
  test("default panels render hero, details, hourly, and daily sections", async () => {
    const frame = await frameFor(configToml({}));
    expect(frame).toContain("CURRENT CONDITIONS");
    expect(frame).toContain("sunrise");
    expect(frame).toContain("temp ");
    expect(frame).toContain("↓ more");
  });

  test("overflowing md panel reveals the daily section on scroll", async () => {
    const store = await makeStore(configToml({}), fixtureForecast());
    const setup = await testRender(<App store={store} nowMs={Date.parse(NOW)} nowUtc={NOW} />, {
      width: 80,
      height: 24,
    });
    try {
      await setup.flush();
      for (let i = 0; i < 40; i++) {
        const frame = setup.captureCharFrame();
        if (frame.includes("Portland") && i > 2) break;
        await sleep(15);
        await setup.flush().catch(() => undefined);
      }
      for (let i = 0; i < 12; i++) {
        if (setup.captureCharFrame().includes("14 day")) return;
        setup.mockInput.pressArrow("down");
        await sleep(20);
        await setup.flush().catch(() => undefined);
      }
      expect(setup.captureCharFrame()).toContain("14 day");
    } finally {
      await setup.renderer.destroy();
    }
  });

  test("panels.details=false drops the details grid but keeps hero", async () => {
    const frame = await frameFor(configToml({ details: false }));
    expect(frame).toContain("feels like");
    expect(frame).not.toContain("sunrise");
    expect(frame).toContain("temp ");
    expect(frame).toContain("14 day");
  });

  test("panels.hourly=false drops the strip but keeps other sections", async () => {
    const frame = await frameFor(configToml({ hourly: false }));
    expect(frame).toContain("CURRENT CONDITIONS");
    expect(frame).not.toContain("temp ");
    expect(frame).toContain("sunrise");
    expect(frame).toContain("14 day");
  });

  test("panels.daily=false drops list and its rule but keeps other sections", async () => {
    const frame = await frameFor(configToml({ daily: false }));
    expect(frame).toContain("CURRENT CONDITIONS");
    expect(frame).not.toContain("14 day");
    expect(frame).not.toContain("Mon ☁️");
    expect(frame).toContain("temp ");
  });

  test("panels.nowcast=true shows a wet-now banner with its bucket strip", async () => {
    const forecast = {
      ...fixtureForecast(),
      minutely15: [
        {
          startUtc: "2026-09-02T12:30:00.000Z",
          endUtc: "2026-09-02T12:45:00.000Z",
          precipMm: 0,
          probabilityPct: 10,
        },
        {
          startUtc: "2026-09-02T12:45:00.000Z",
          endUtc: "2026-09-02T13:00:00.000Z",
          precipMm: 0.2,
          probabilityPct: 80,
        },
        {
          startUtc: "2026-09-02T13:00:00.000Z",
          endUtc: "2026-09-02T13:15:00.000Z",
          precipMm: 0.2,
          probabilityPct: 80,
        },
        {
          startUtc: "2026-09-02T13:15:00.000Z",
          endUtc: "2026-09-02T13:30:00.000Z",
          precipMm: 0,
          probabilityPct: 10,
        },
      ],
    };
    const frame = await frameFor(configToml({}), forecast);
    expect(frame).toContain("Rain stopping");
    // Series from the bucket containing 16:15 (labeled 16:30, [16:15,16:30)):
    // [0.2, 0] → moderate ▅ then dry ▁, on the row right below the sentence.
    const lines = frame.split("\n");
    const bannerIdx = lines.findIndex((line) => line.includes("Rain stopping"));
    expect(lines[bannerIdx + 1]).toContain("▅▁");
  });

  test("dry period renders neither banner nor strip", async () => {
    const frame = await frameFor(configToml({}));
    expect(frame).not.toContain("▔");
  });

  test("xs keeps the wet banner prose-only (no strip row)", async () => {
    const forecast = {
      ...fixtureForecast(),
      minutely15: [
        {
          startUtc: "2026-09-02T12:45:00.000Z",
          endUtc: "2026-09-02T13:00:00.000Z",
          precipMm: 0.6,
          probabilityPct: 80,
        },
        {
          startUtc: "2026-09-02T13:00:00.000Z",
          endUtc: "2026-09-02T13:15:00.000Z",
          precipMm: 0.05,
          probabilityPct: 60,
        },
      ],
    };
    const frame = await frameFor(configToml({}), forecast, 40);
    expect(frame).toContain("Rain for at least 30 min");
    expect(frame).not.toContain("█▃");
  });

  test("panels.nowcast=false suppresses even a wet-now banner", async () => {
    const forecast = {
      ...fixtureForecast(),
      minutely15: [
        {
          startUtc: "2026-09-02T12:45:00.000Z",
          endUtc: "2026-09-02T13:00:00.000Z",
          precipMm: 0.2,
          probabilityPct: 80,
        },
      ],
    };
    const frame = await frameFor(configToml({ nowcast: false }), forecast);
    expect(frame).not.toContain("Rain");
  });

  test("hasMinutePrecip:false hides banner even with panels.nowcast=true (NWS)", async () => {
    const forecast = {
      ...fixtureForecast(),
      hasMinutePrecip: false,
      minutely15: [],
    };
    const frame = await frameFor(configToml({}), forecast);
    expect(frame).not.toContain("▔");
    expect(frame).not.toContain("Nowcast unavailable");
    expect(frame).not.toContain("Dry");
    const wetAttempt = {
      ...fixtureForecast(),
      hasMinutePrecip: false,
      minutely15: [
        {
          startUtc: "2026-09-02T12:45:00.000Z",
          endUtc: "2026-09-02T13:00:00.000Z",
          precipMm: 0.6,
          probabilityPct: 80,
        },
      ],
    };
    const frame2 = await frameFor(configToml({}), wetAttempt);
    expect(frame2).not.toContain("▔");
    expect(frame2).not.toContain("Rain");
  });
});

describe("refresh error banner", () => {
  const LONG_ERROR =
    "openmeteo request failed: upstream gateway timed out after 10000ms while fetching the forecast";

  async function settledFrame(withError: boolean): Promise<string> {
    let calls = 0;
    const fetcher: ForecastFetcher = () => {
      calls += 1;
      if (withError && calls > 1) return Promise.reject(new Error(LONG_ERROR));
      return Promise.resolve({ forecast: fixtureForecast(), stale: false });
    };
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-panels-test-"));
    tmpDirs.push(dir);
    await writeFile(join(dir, "config.toml"), configToml({}), "utf8");
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    const setup = await testRender(<App store={store} nowMs={Date.parse(NOW)} nowUtc={NOW} />, {
      width: 48,
      height: 18,
    });
    try {
      await setup.flush();
      const deadline = Date.now() + 3000;
      let frame = "";
      let ready = false;
      while (Date.now() < deadline) {
        frame = setup.captureCharFrame();
        if (frame.includes("Portland") && frame.includes("feels like")) {
          ready = true;
          break;
        }
        await sleep(15);
        await setup.flush().catch(() => undefined);
      }
      if (!ready) throw new Error(`timed out waiting for initial sm frame:\n${frame}`);
      if (!withError) return frame;
      await store.getState().loadForecast("portland", { bypassCache: true });
      const settled = Date.now() + 3000;
      let errReady = false;
      while (Date.now() < settled) {
        frame = setup.captureCharFrame();
        if (frame.includes("press r to retry")) {
          errReady = true;
          break;
        }
        await sleep(15);
        await setup.flush().catch(() => undefined);
      }
      if (!errReady) throw new Error(`timed out waiting for error banner:\n${frame}`);
      return frame;
    } finally {
      await setup.renderer.destroy();
    }
  }

  test("a long error stays a four-row box at 48x18 and does not clip the main panel", async () => {
    const clean = await settledFrame(false);
    const frame = await settledFrame(true);
    const rows = frame.split("\n");

    const top = rows.findIndex((row) => row.includes("┌─error") || row.includes("┌─ error"));
    expect(top).toBeGreaterThanOrEqual(0);
    expect(rows[top + 1]).toContain("openmeteo request failed");
    expect(rows[top + 1]).toContain("…");
    expect(rows[top + 2]).toContain("press r to retry");
    expect(rows[top + 3]).toMatch(/^└─+┘/);
    expect(rows[top + 4]).toContain("observatory");

    for (const row of rows.slice(top, top + 4)) {
      expect(displayWidth(row.trimEnd())).toBeLessThanOrEqual(48);
    }
    expect(rows[top + 1]?.trimEnd().endsWith("│")).toBe(true);
    expect(rows[top + 2]?.trimEnd().endsWith("│")).toBe(true);

    expect(clean).toContain("↓ more");
    expect(frame).toContain("↓ more");
    expect(rows.filter((row) => row.includes("↓ more"))).toHaveLength(1);

    const cleanRows = clean.split("\n");
    expect(rows.findIndex((row) => row.includes("observatory"))).toBe(top + 4);
    expect(rows.findIndex((row) => row.includes("↓ more"))).toBe(
      cleanRows.findIndex((row) => row.includes("↓ more")),
    );
  }, 30_000);
});
