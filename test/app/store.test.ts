import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTION_ERROR_TTL_MS,
  createStoreInstance,
  DELETE_ARM_TTL_MS,
  type ForecastFetcher,
  isActionErrorActive,
  MIN_REFRESH_LOOP_PERIOD_MS,
  REFRESH_LOOP_MARGIN_MS,
  type RefreshTimerDeps,
  refreshLoopPeriodMs,
  withRepairedDefault,
} from "../../src/app/store";
import { loadConfig } from "../../src/lib/config/load";
import { DEFAULT_CONFIG } from "../../src/lib/config/schema";
import { ProviderError } from "../../src/lib/providers/types";
import type { CurrentObs, NormalizedForecast } from "../../src/lib/weather/types";
import { stubNullAirQuality, stubNullAirQualityFetcher } from "../helpers";

const NOW = "2026-08-24T12:00:00.000Z";

const CONFIG_TOML = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "london"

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

[panels]
nowcast = true
details = true
hourly = true
daily = true
`;

const NO_DEFAULT_TOML = CONFIG_TOML.replace('default_location = "london"\n', "");

const NWS_TOML = CONFIG_TOML.replace("schema_version = 1", 'schema_version = 3\nprovider = "nws"');

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeConfigDir(toml: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
  tmpDirs.push(dir);
  await writeFile(join(dir, "config.toml"), toml, "utf8");
  return dir;
}

function stubFetcher(
  forecast?: NormalizedForecast,
  failWith?: ProviderError,
): ForecastFetcher & {
  calls: { locations: string[]; maxAges: number[]; windows: unknown[]; providers: unknown[] };
} {
  const calls = {
    locations: [] as string[],
    maxAges: [] as number[],
    windows: [] as unknown[],
    providers: [] as unknown[],
  };
  return Object.assign(
    (
      location: { latitude: number; longitude: number },
      opts: { maxAgeMinutes: number; window: unknown; provider?: string },
    ) => {
      calls.locations.push(`${location.latitude},${location.longitude}`);
      calls.maxAges.push(opts.maxAgeMinutes);
      calls.windows.push(opts.window);
      calls.providers.push(opts.provider);
      if (failWith) return Promise.reject(failWith);
      return Promise.resolve({ forecast: forecast ?? makeForecast(), stale: false });
    },
    { calls },
  );
}

function makeForecast(temperatureC = 18): NormalizedForecast {
  const current: CurrentObs = {
    timeUtc: NOW,
    temperatureC,
    apparentC: temperatureC,
    humidityPct: 50,
    condition: "clear",
    windSpeedKmh: 8,
    windDirectionDeg: 200,
    windGustKmh: null,
    pressureHpa: null,
    dewPointC: null,
    visibilityM: null,
    uvIndex: null,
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
    daily: [],
  };
}

describe("store", () => {
  test("passes the configured provider id to the forecast fetcher; skips air quality without provider support", async () => {
    const dir = await makeConfigDir(NWS_TOML);
    const fetcher = stubFetcher();
    const aqCalls: unknown[] = [];
    const aqFetcher = (
      _location: { latitude: number; longitude: number },
      opts?: { provider?: string },
    ) => {
      aqCalls.push(opts?.provider);
      return Promise.resolve(stubNullAirQuality);
    };
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: aqFetcher,
    });

    await store.getState().init();

    expect(store.getState().config.provider).toBe("nws");
    expect(fetcher.calls.providers).toEqual(["nws", "nws"]);
    expect(aqCalls).toEqual([]);
    expect(store.getState().airQuality).toBeNull();
    expect(store.getState().airQualityBySlug).toEqual({});
    store.getState().dispose();
  });

  test("still fetches air quality with the provider id under openmeteo", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const aqCalls: unknown[] = [];
    const aqFetcher = (
      _location: { latitude: number; longitude: number },
      opts?: { provider?: string },
    ) => {
      aqCalls.push(opts?.provider);
      return Promise.resolve(stubNullAirQuality);
    };
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: aqFetcher,
    });

    await store.getState().init();

    expect(store.getState().config.provider).toBe("openmeteo");
    expect(aqCalls).toEqual(["openmeteo", "openmeteo"]);
    store.getState().dispose();
  });

  test("defaults the provider to openmeteo when config omits it", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().config.provider).toBe("openmeteo");
    expect(fetcher.calls.providers).toEqual(["openmeteo", "openmeteo"]);
    store.getState().dispose();
  });

  test("init loads config and picks default_location", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().activeSlug).toBe("london");
    expect(store.getState().config.units).toBe("metric");
    expect(fetcher.calls.locations).toEqual(["51.5072,-0.1276", "45.5202,-122.6765"]);
    expect(store.getState().forecastBySlug.london?.forecast.current.temperatureC).toBe(18);
    expect(store.getState().loadingSlugs).toEqual({});
  });

  test("passes the configured forecast window to the fetcher", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(fetcher.calls.windows).toEqual([
      { forecastDays: 7, forecastHours: 24 },
      { forecastDays: 7, forecastHours: 24 },
    ]);
  });

  test("honors daily_days and hourly_hours config overrides", async () => {
    const toml = CONFIG_TOML.replace(
      "refresh_minutes = 10\n",
      "refresh_minutes = 10\ndaily_days = 10\nhourly_hours = 48\n",
    );
    const dir = await makeConfigDir(toml);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(fetcher.calls.windows).toEqual([
      { forecastDays: 10, forecastHours: 48 },
      { forecastDays: 10, forecastHours: 48 },
    ]);
  });

  test("init falls back to the first location when no default is set", async () => {
    const dir = await makeConfigDir(NO_DEFAULT_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().activeSlug).toBe("portland");
  });

  test("empty config becomes ready without fetching a location", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().initStatus).toBe("ready");
    expect(store.getState().config.locations).toEqual([]);
    expect(store.getState().activeSlug).toBeNull();
    expect(fetcher.calls.locations).toEqual([]);
  });

  test("init populates forecastBySlug for every configured location", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const temps = new Map<string, number>([
      ["51.5072,-0.1276", 11],
      ["45.5202,-122.6765", 22],
    ]);
    const calls: string[] = [];
    const fetcher: ForecastFetcher = (location) => {
      const key = `${location.latitude},${location.longitude}`;
      calls.push(key);
      return Promise.resolve({ forecast: makeForecast(temps.get(key)), stale: false });
    };
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(calls).toEqual(["51.5072,-0.1276", "45.5202,-122.6765"]);
    expect(Object.keys(store.getState().forecastBySlug).sort()).toEqual(["london", "portland"]);
    expect(store.getState().forecastBySlug.london?.forecast.current.temperatureC).toBe(11);
    expect(store.getState().forecastBySlug.portland?.forecast.current.temperatureC).toBe(22);
    expect(store.getState().loadingSlugs).toEqual({});
    store.getState().dispose();
  });

  test("init resolves before slow prefetches of non-active locations finish", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const gates = new Map<
      string,
      (result: { forecast: NormalizedForecast; stale: boolean }) => void
    >();
    const fetcher: ForecastFetcher = (location) => {
      const key = `${location.latitude},${location.longitude}`;
      if (key === "51.5072,-0.1276") {
        return Promise.resolve({ forecast: makeForecast(11), stale: false });
      }
      return new Promise((resolve) => {
        gates.set(key, resolve);
      });
    };
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().activeSlug).toBe("london");
    expect(store.getState().forecastBySlug.london?.forecast.current.temperatureC).toBe(11);
    expect(store.getState().forecastBySlug.portland).toBeUndefined();
    expect(store.getState().loadingSlugs.portland).toBe(true);

    const release = gates.get("45.5202,-122.6765");
    if (!release) throw new Error("prefetch for portland never started");
    release({ forecast: makeForecast(22), stale: false });
    await Promise.resolve();

    expect(store.getState().forecastBySlug.portland?.forecast.current.temperatureC).toBe(22);
    expect(store.getState().loadingSlugs).toEqual({});
    store.getState().dispose();
  });

  test("completeOnboarding atomically saves units and the first default location", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const path = join(dir, "config.toml");
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: path,
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();

    const completed = await store.getState().completeOnboarding(
      {
        slug: "tokyo-jp",
        label: "Tokyo, jp",
        latitude: 35.68,
        longitude: 139.69,
      },
      "metric",
    );

    expect(completed).toBe(true);
    expect(store.getState().config.units).toBe("metric");
    expect(store.getState().config.default_location).toBe("tokyo-jp");
    expect(store.getState().activeSlug).toBe("tokyo-jp");
    expect(fetcher.calls.locations).toEqual(["35.68,139.69"]);
    const text = await readFile(path, "utf8");
    expect(text).toContain('units = "metric"');
    expect(text).toContain('default_location = "tokyo-jp"');
    expect(text).toContain('slug = "tokyo-jp"');
    store.getState().dispose();
  });

  test("completeOnboarding leaves state empty when the atomic save fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const path = join(dir, "config.toml");
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: path,
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await mkdir(path);

    const completed = await store.getState().completeOnboarding(
      {
        slug: "tokyo-jp",
        label: "Tokyo, jp",
        latitude: 35.68,
        longitude: 139.69,
      },
      "metric",
    );

    expect(completed).toBe(false);
    expect(store.getState().config.locations).toEqual([]);
    expect(store.getState().activeSlug).toBeNull();
    expect(fetcher.calls.locations).toEqual([]);
    expect(store.getState().lastActionError).toBeDefined();
  });

  test("config read failure lands in lastActionError, never throws", async () => {
    // A directory at the config path makes readFile reject with EISDIR.
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const store = createStoreInstance({
      configPath: dir,
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().lastActionError).toBeDefined();
    expect(store.getState().activeSlug).toBeNull();
  });

  test("cycleLocation wraps around both ends", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().activeSlug).toBe("london");

    store.getState().cycleLocation(1);
    expect(store.getState().activeSlug).toBe("portland");

    store.getState().cycleLocation(-1);
    expect(store.getState().activeSlug).toBe("london");

    store.getState().cycleLocation(-1);
    expect(store.getState().activeSlug).toBe("portland");

    store.getState().cycleLocation(-1);
    expect(store.getState().activeSlug).toBe("london");

    store.getState().cycleLocation(1);
    expect(store.getState().activeSlug).toBe("portland");
  });

  test("switchLocation ignores unknown slugs and loads known ones", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    fetcher.calls.locations.length = 0;

    store.getState().switchLocation("nowhere");
    expect(store.getState().activeSlug).toBe("london");

    store.getState().switchLocation("portland");
    expect(store.getState().activeSlug).toBe("portland");
    expect(fetcher.calls.locations).toEqual(["45.5202,-122.6765"]);
  });

  test("fetch failure lands in errorBySlug and clears loading", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const failing = stubFetcher(undefined, new ProviderError("upstream down", "stub"));
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: failing,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().errorBySlug.london).toBe("upstream down");
    expect(store.getState().loadingSlugs).toEqual({});
    expect(store.getState().forecastBySlug.london).toBeUndefined();
  });

  test("refresh bypasses freshness by requesting maxAgeMinutes 0", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    fetcher.calls.maxAges.length = 0;

    await store.getState().refresh("london");
    expect(fetcher.calls.maxAges).toEqual([0]);

    await store.getState().loadForecast("london");
    expect(fetcher.calls.maxAges).toEqual([0, 10]);
  });

  test("toggleUnits flips units and persists to disk", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();

    await store.getState().toggleUnits();

    expect(store.getState().config.units).toBe("imperial");
    const text = await readFile(join(dir, "config.toml"), "utf8");
    expect(text).toContain('units = "imperial"');
    expect(text).toContain('default_location = "london"');
    expect(text).toContain('slug = "portland"');
    expect(store.getState().lastActionError).toBeUndefined();

    await store.getState().toggleUnits();
    expect(store.getState().config.units).toBe("metric");
  });

  test("toggleUnits with mixed prefs flips only temp and preserves other prefs on disk", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    store.setState({
      config: {
        ...store.getState().config,
        units: "metric",
        unit_prefs: { temp: "metric", wind: "imperial", precip: "metric", pressure: "metric" },
      },
    });
    await store.getState().toggleUnits();
    const cfg = store.getState().config;
    expect(cfg.units).toBe("imperial");
    expect(cfg.unit_prefs).toEqual({
      temp: "imperial",
      wind: "imperial",
      precip: "metric",
      pressure: "metric",
    });
    const text = await readFile(join(dir, "config.toml"), "utf8");
    expect(text).toContain("[units]");
    expect(text).toContain('temp = "imperial"');
    expect(text).toContain('wind = "imperial"');
    expect(text).toContain('precip = "metric"');
    expect(text).toContain('pressure = "metric"');
    store.getState().dispose();
  });

  test("toggleUnits with uniform prefs flips all four", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    store.setState({
      config: {
        ...store.getState().config,
        units: "imperial",
        unit_prefs: {
          temp: "imperial",
          wind: "imperial",
          precip: "imperial",
          pressure: "imperial",
        },
      },
    });
    await store.getState().toggleUnits();
    const cfg = store.getState().config;
    expect(cfg.units).toBe("metric");
    expect(cfg.unit_prefs).toEqual({
      temp: "metric",
      wind: "metric",
      precip: "metric",
      pressure: "metric",
    });
    const text = await readFile(join(dir, "config.toml"), "utf8");
    expect(text).toContain('units = "metric"');
    expect(text).not.toContain("[units]");
    store.getState().dispose();
  });

  test("toggleUnits with legacy scalar-only config treats as uniform and flips all", async () => {
    const toml = `schema_version = 3
units = "metric"
refresh_minutes = 10
theme = "night"

[[locations]]
slug = "london"
label = "London"
latitude = 51.5072
longitude = -0.1276
`;
    const dir = await makeConfigDir(toml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().config.units).toBe("metric");
    expect(store.getState().config.unit_prefs).toEqual({
      temp: "metric",
      wind: "metric",
      precip: "metric",
      pressure: "metric",
    });
    await store.getState().toggleUnits();
    const cfg = store.getState().config;
    expect(cfg.units).toBe("imperial");
    expect(cfg.unit_prefs).toEqual({
      temp: "imperial",
      wind: "imperial",
      precip: "imperial",
      pressure: "imperial",
    });
    const text = await readFile(join(dir, "config.toml"), "utf8");
    expect(text).toContain('units = "imperial"');
    store.getState().dispose();
  });

  test("persist failure surfaces in lastActionError", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    await writeFile(join(dir, "blocked"), "", "utf8");
    const store = createStoreInstance({
      configPath: join(dir, "blocked", "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().config.units).toBe("imperial");

    await store.getState().toggleUnits();

    expect(store.getState().lastActionError).toBeDefined();
  });

  test("helpOpen toggles independently of weather actions", async () => {
    const store = createStoreInstance({
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    expect(store.getState().helpOpen).toBe(false);

    store.getState().toggleHelp();
    expect(store.getState().helpOpen).toBe(true);

    store.getState().toggleHelp();
    expect(store.getState().helpOpen).toBe(false);
  });
});

describe("delete arm/confirm", () => {
  async function armedStore() {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    return store;
  }

  test("arm sets state that lazily expires after the ttl", async () => {
    const store = await armedStore();
    expect(store.getState().deleteArmedAtMs).toBeNull();

    store.getState().armDelete();
    const armedAt = store.getState().deleteArmedAtMs;
    if (armedAt === null) throw new Error("armDelete did not record a timestamp");

    expect(store.getState().deleteArmed(armedAt)).toBe(true);
    expect(store.getState().deleteArmed(armedAt + DELETE_ARM_TTL_MS - 1)).toBe(true);
    expect(store.getState().deleteArmed(armedAt + DELETE_ARM_TTL_MS)).toBe(false);
  });

  test("disarmDelete clears the armed state immediately", async () => {
    const store = await armedStore();
    store.getState().armDelete();
    expect(store.getState().deleteArmedAtMs).not.toBeNull();

    store.getState().disarmDelete();
    expect(store.getState().deleteArmedAtMs).toBeNull();
    expect(store.getState().deleteArmed(Date.now())).toBe(false);
  });

  test("second delete within the window deletes and clears the arm", async () => {
    const store = await armedStore();
    store.getState().armDelete();

    await store.getState().deleteActiveLocation();

    expect(store.getState().config.locations.map((loc) => loc.slug)).toEqual(["portland"]);
    expect(store.getState().activeSlug).toBe("portland");
    expect(store.getState().deleteArmedAtMs).toBeNull();
  });

  test("cycleLocation clears the armed state", async () => {
    const store = await armedStore();
    const before = store.getState().activeSlug;
    store.getState().armDelete();
    expect(store.getState().deleteArmedAtMs).not.toBeNull();

    store.getState().cycleLocation(1);

    expect(store.getState().activeSlug).not.toBe(before);
    expect(store.getState().deleteArmedAtMs).toBeNull();
  });

  test("opening the search overlay disarms", async () => {
    const store = await armedStore();
    store.getState().armDelete();

    store.getState().setOverlayOpen(true);

    expect(store.getState().deleteArmedAtMs).toBeNull();
  });

  test("last-location guard holds while armed and still consumes the arm", async () => {
    const singleTOML = CONFIG_TOML.replace(
      `
[[locations]]
slug = "london"
label = "London"
latitude = 51.5072
longitude = -0.1276
`,
      "\n",
    ).replace('default_location = "london"', 'default_location = "portland"');
    const dir = await makeConfigDir(singleTOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    store.getState().armDelete();

    await store.getState().deleteActiveLocation();

    expect(store.getState().config.locations.map((loc) => loc.slug)).toEqual(["portland"]);
    expect(store.getState().activeSlug).toBe("portland");
    expect(store.getState().lastActionError).toBe("cannot delete the only location");
    expect(store.getState().deleteArmedAtMs).toBeNull();
  });
});

describe("deleteLocation (arbitrary slug)", () => {
  async function makeStore() {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    return { store, dir };
  }

  test("deleting a non-active location persists and leaves active untouched", async () => {
    const { store, dir } = await makeStore();
    expect(store.getState().activeSlug).toBe("london");

    await store.getState().deleteLocation("portland");

    expect(store.getState().config.locations.map((loc) => loc.slug)).toEqual(["london"]);
    expect(store.getState().activeSlug).toBe("london");
    expect(store.getState().lastActionError).toBeUndefined();
    const text = await readFile(join(dir, "config.toml"), "utf8");
    expect(text).not.toContain('slug = "portland"');
    expect(text).toContain('slug = "london"');
  });

  test("deleting the default (non-active) reassigns default to the first remaining", async () => {
    const { store, dir } = await makeStore();
    expect(store.getState().activeSlug).toBe("london");

    await store.getState().deleteLocation("london");

    expect(store.getState().config.locations.map((loc) => loc.slug)).toEqual(["portland"]);
    expect(store.getState().activeSlug).toBe("portland");
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("portland");
  });

  test("unknown slug is a no-op", async () => {
    const { store } = await makeStore();
    await store.getState().deleteLocation("nope");
    expect(store.getState().config.locations).toHaveLength(2);
    expect(store.getState().lastActionError).toBeUndefined();
  });

  test("setLocationsOpen disarms and closes the search overlay; setOverlayOpen closes locations", async () => {
    const { store } = await makeStore();
    store.getState().armDelete();
    store.getState().setOverlayOpen(true);

    store.getState().setLocationsOpen(true);

    expect(store.getState().locationsOpen).toBe(true);
    expect(store.getState().overlayOpen).toBe(false);
    expect(store.getState().deleteArmedAtMs).toBeNull();

    store.getState().setOverlayOpen(true);

    expect(store.getState().overlayOpen).toBe(true);
    expect(store.getState().locationsOpen).toBe(false);
  });

  test("day detail state is modal and closes when another overlay opens", async () => {
    const { store } = await makeStore();
    store.getState().armDelete();
    store.getState().setDayDetailDate("2026-08-24");

    expect(store.getState().dayDetailDate).toBe("2026-08-24");
    expect(store.getState().overlayOpen).toBe(false);
    expect(store.getState().locationsOpen).toBe(false);
    expect(store.getState().deleteArmedAtMs).toBeNull();

    store.getState().setOverlayOpen(true);
    expect(store.getState().dayDetailDate).toBeNull();

    store.getState().setDayDetailDate("2026-08-25");
    store.getState().setLocationsOpen(true);
    expect(store.getState().dayDetailDate).toBeNull();
  });
});

interface FakeRefreshTimers extends RefreshTimerDeps {
  advance(ms: number): Promise<void>;
  pending(): number;
  periods(): number[];
}

function makeFakeTimers(): FakeRefreshTimers {
  const jobs = new Map<number, { at: number; periodMs: number; handler: () => void }>();
  const registeredPeriods: number[] = [];
  let nextId = 1;
  let now = 0;
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    setInterval(handler, ms) {
      const id = nextId++;
      registeredPeriods.push(ms);
      jobs.set(id, { at: now + ms, periodMs: ms, handler });
      return id;
    },
    clearInterval(handle) {
      if (typeof handle === "number") jobs.delete(handle);
    },
    pending: () => jobs.size,
    periods: () => [...registeredPeriods],
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...jobs.entries()]
          .filter(([, job]) => job.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        due[1].at += due[1].periodMs;
        due[1].handler();
        await flush();
      }
      now = target;
    },
  };
}

describe("store auto-refresh", () => {
  const TTL_MS = 10 * 60_000;
  const PERIOD_MS = refreshLoopPeriodMs(10);

  function makeFetcher(): ForecastFetcher & { calls: string[] } {
    const calls: string[] = [];
    return Object.assign(
      (location: { latitude: number; longitude: number }) => {
        calls.push(`${location.latitude},${location.longitude}`);
        return Promise.resolve({ forecast: makeForecast(), stale: false });
      },
      { calls },
    );
  }

  async function timedStore(fetcher: ForecastFetcher, timers: FakeRefreshTimers) {
    const dir = await makeConfigDir(CONFIG_TOML);
    return createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      refreshTimers: timers,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
  }

  test("two virtual periods fire two background fetches on a single timer", async () => {
    const timers = makeFakeTimers();
    const fetcher = makeFetcher();
    const store = await timedStore(fetcher, timers);

    await store.getState().init();
    expect(store.getState().activeSlug).toBe("london");
    // init fetched london plus prefetched portland; only the loop adds more.
    expect(fetcher.calls.length).toBe(2);
    expect(timers.pending()).toBe(1);

    await timers.advance(PERIOD_MS - 1);
    expect(fetcher.calls.length).toBe(2);

    await timers.advance(1);
    expect(fetcher.calls.length).toBe(3);
    expect(timers.pending()).toBe(1);

    await timers.advance(PERIOD_MS);
    expect(fetcher.calls.length).toBe(4);
    expect(timers.pending()).toBe(1);

    store.getState().dispose();
  });

  test("loop period sits strictly above the cache TTL so every tick misses the inclusive boundary", async () => {
    const timers = makeFakeTimers();
    const store = await timedStore(makeFetcher(), timers);

    await store.getState().init();

    expect(timers.periods()).toEqual([TTL_MS + REFRESH_LOOP_MARGIN_MS]);
    const [period] = timers.periods();
    expect(period).toBeDefined();
    expect(period).toBeGreaterThan(TTL_MS);

    store.getState().dispose();
  });

  test("repeated init and manual refresh never stack timers", async () => {
    const timers = makeFakeTimers();
    const fetcher = makeFetcher();
    const store = await timedStore(fetcher, timers);

    await store.getState().init();
    await store.getState().init();
    await store.getState().refresh(store.getState().activeSlug);
    expect(timers.pending()).toBe(1);

    await timers.advance(PERIOD_MS);
    store.getState().dispose();
  });

  test("dispose stops the loop and blocks future scheduling", async () => {
    const timers = makeFakeTimers();
    const fetcher = makeFetcher();
    const store = await timedStore(fetcher, timers);

    await store.getState().init();
    expect(timers.pending()).toBe(1);

    store.getState().dispose();
    expect(timers.pending()).toBe(0);

    const after = fetcher.calls.length;
    await timers.advance(PERIOD_MS * 3);
    expect(fetcher.calls.length).toBe(after);

    store.getState().switchLocation("london");
    expect(timers.pending()).toBe(0);

    store.getState().dispose();
  });

  test("slug switch resets the interval to the new location", async () => {
    const timers = makeFakeTimers();
    const fetcher = makeFetcher();
    const store = await timedStore(fetcher, timers);

    await store.getState().init();
    expect(store.getState().activeSlug).toBe("london");
    fetcher.calls.length = 0;

    await timers.advance(PERIOD_MS - 1000);
    store.getState().switchLocation("portland");
    expect(fetcher.calls).toEqual(["45.5202,-122.6765"]);
    expect(timers.pending()).toBe(1);

    await timers.advance(PERIOD_MS - 1000);
    expect(fetcher.calls.length).toBe(1);

    await timers.advance(1000);
    expect(fetcher.calls).toEqual(["45.5202,-122.6765", "45.5202,-122.6765"]);

    store.getState().dispose();
  });

  test("init failure leaves no timer behind", async () => {
    const timers = makeFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const store = createStoreInstance({
      configPath: dir,
      fetchForecast: makeFetcher(),
      refreshTimers: timers,
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();

    expect(store.getState().lastActionError).toBeDefined();
    expect(timers.pending()).toBe(0);
  });

  test("addLocation persists before applying config and switches on success", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();

    const ok = await store.getState().addLocation({
      slug: "oslo",
      label: "Oslo",
      latitude: 59.9139,
      longitude: 10.7522,
    });

    expect(ok).toBe(true);
    const state = store.getState();
    expect(state.lastActionError).toBeUndefined();
    expect(state.lastActionErrorAtMs).toBeNull();
    expect(state.config.locations.map((loc) => loc.slug)).toEqual(["portland", "london", "oslo"]);
    expect(state.activeSlug).toBe("oslo");
    const saved = await readFile(join(dir, "config.toml"), "utf8");
    expect(saved).toContain("oslo");
    store.getState().dispose();
  });

  test("addLocation with an unsavable entry leaves config and slug untouched", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const fetcher = stubFetcher();
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();

    const ok = await store.getState().addLocation({
      slug: "bogus",
      label: "Bogus",
      latitude: 999,
      longitude: 999,
    });

    expect(ok).toBe(false);
    const state = store.getState();
    expect(state.lastActionError).toBeDefined();
    expect(state.lastActionErrorAtMs).not.toBeNull();
    expect(isActionErrorActive(state.lastActionErrorAtMs, Date.now())).toBe(true);
    expect(state.config.locations.map((loc) => loc.slug)).toEqual(["portland", "london"]);
    expect(state.activeSlug).toBe("london");
    const saved = await readFile(join(dir, "config.toml"), "utf8");
    expect(saved).not.toContain("bogus");
    store.getState().dispose();
  });

  test("concurrent loadForecast calls share one in-flight fetch", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const pending: Array<(v: { forecast: NormalizedForecast; stale: boolean }) => void> = [];
    let calls = 0;
    const fetcher: ForecastFetcher = () => {
      calls += 1;
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    };
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: fetcher,
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    store.setState({
      config: {
        ...DEFAULT_CONFIG,
        default_location: "portland",
        locations: [
          { slug: "portland", label: "Portland", latitude: 45.5202, longitude: -122.6765 },
        ],
      },
      activeSlug: "portland",
    });

    const a = store.getState().loadForecast("portland");
    const b = store.getState().loadForecast("portland", { bypassCache: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(1);

    pending.shift()?.({ forecast: makeForecast(21), stale: false });
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    const entry = store.getState().forecastBySlug.portland;
    expect(entry?.forecast.current.temperatureC).toBe(21);
    expect(store.getState().loadingSlugs.portland).toBeUndefined();

    const c = store.getState().loadForecast("portland");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(2);
    pending.shift()?.({ forecast: makeForecast(22), stale: false });
    await c;
    expect(store.getState().forecastBySlug.portland?.forecast.current.temperatureC).toBe(22);
    store.getState().dispose();
  });
});

describe("action error transient", () => {
  test("addLocation failure sets timestamp and isActionErrorActive respects TTL", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    const ok = await store.getState().addLocation({
      slug: "bogus",
      label: "Bogus",
      latitude: 999,
      longitude: 999,
    });
    expect(ok).toBe(false);
    const at = store.getState().lastActionErrorAtMs;
    if (at === null) throw new Error("expected timestamp");
    expect(isActionErrorActive(at, at)).toBe(true);
    expect(isActionErrorActive(at, at + ACTION_ERROR_TTL_MS - 1)).toBe(true);
    expect(isActionErrorActive(at, at + ACTION_ERROR_TTL_MS)).toBe(false);
    expect(isActionErrorActive(at, at + ACTION_ERROR_TTL_MS + 1000)).toBe(false);
    store.getState().dispose();
  });

  test("successful addLocation clears a prior action error", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store
      .getState()
      .addLocation({ slug: "bogus", label: "Bogus", latitude: 999, longitude: 999 });
    expect(store.getState().lastActionError).toBeDefined();
    const ok = await store.getState().addLocation({
      slug: "oslo",
      label: "Oslo",
      latitude: 59.9,
      longitude: 10.7,
    });
    expect(ok).toBe(true);
    expect(store.getState().lastActionError).toBeUndefined();
    expect(store.getState().lastActionErrorAtMs).toBeNull();
    store.getState().dispose();
  });

  test("next action (switchLocation) clears the transient error", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store
      .getState()
      .addLocation({ slug: "bogus", label: "Bogus", latitude: 999, longitude: 999 });
    expect(store.getState().lastActionError).toBeDefined();
    store.getState().switchLocation("portland");
    expect(store.getState().lastActionError).toBeUndefined();
    expect(store.getState().lastActionErrorAtMs).toBeNull();
    store.getState().dispose();
  });

  test("auto-clears after ACTION_ERROR_TTL_MS via timer", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store
      .getState()
      .addLocation({ slug: "bogus", label: "Bogus", latitude: 999, longitude: 999 });
    expect(store.getState().lastActionError).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, ACTION_ERROR_TTL_MS + 100));
    expect(store.getState().lastActionError).toBeUndefined();
    expect(store.getState().lastActionErrorAtMs).toBeNull();
    store.getState().dispose();
  }, 30_000);

  test("deleteLocation guard sets transient that is visible via isActionErrorActive", async () => {
    const singleTOML = CONFIG_TOML.replace(
      `
[[locations]]
slug = "london"
label = "London"
latitude = 51.5072
longitude = -0.1276
`,
      "\n",
    ).replace('default_location = "london"', 'default_location = "portland"');
    const dir = await makeConfigDir(singleTOML);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store.getState().deleteLocation("portland");
    expect(store.getState().lastActionError).toBe("cannot delete the only location");
    const at = store.getState().lastActionErrorAtMs;
    expect(at).not.toBeNull();
    if (at !== null) expect(isActionErrorActive(at, Date.now())).toBe(true);
    store.getState().dispose();
  });

  test("failed save while deleting the ACTIVE location still surfaces the error", async () => {
    const dir = await makeConfigDir(CONFIG_TOML);
    const path = join(dir, "config.toml");
    const store = createStoreInstance({
      configPath: path,
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().activeSlug).toBe("london");

    await rm(path);
    await mkdir(path);
    await store.getState().deleteLocation("london");

    expect(store.getState().lastActionError).toBeDefined();
    expect(store.getState().lastActionErrorAtMs).not.toBeNull();
    store.getState().dispose();
  });

  test("init failure error persists past the action-error TTL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-store-test-"));
    tmpDirs.push(dir);
    const store = createStoreInstance({
      configPath: dir,
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });

    await store.getState().init();
    expect(store.getState().initStatus).toBe("error");
    const message = store.getState().lastActionError;
    expect(message).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, ACTION_ERROR_TTL_MS + 150));
    expect(store.getState().lastActionError).toBe(message);
    store.getState().dispose();
  }, 30_000);
});

describe("refreshLoopPeriodMs", () => {
  test("pads 30s above the configured TTL", () => {
    expect(refreshLoopPeriodMs(10)).toBe(10 * 60_000 + REFRESH_LOOP_MARGIN_MS);
    expect(refreshLoopPeriodMs(120)).toBe(120 * 60_000 + REFRESH_LOOP_MARGIN_MS);
  });

  test("sits strictly above the inclusive cache TTL for every sane config, including 1 minute", () => {
    for (const minutes of [1, 2, 5, 10, 60, 120]) {
      expect(refreshLoopPeriodMs(minutes)).toBeGreaterThan(minutes * 60_000);
    }
    expect(refreshLoopPeriodMs(1)).toBe(60_000 + REFRESH_LOOP_MARGIN_MS);
  });

  test("never drops below the floor plus margin", () => {
    expect(refreshLoopPeriodMs(0)).toBe(MIN_REFRESH_LOOP_PERIOD_MS + REFRESH_LOOP_MARGIN_MS);
  });
});

describe("withRepairedDefault", () => {
  test("replaces stale default with first location slug", async () => {
    const { SCHEMA_VERSION, tuiConfigSchema } = await import("../../src/lib/config/schema");
    const cfg = tuiConfigSchema.parse({
      schema_version: SCHEMA_VERSION,
      default_location: "ghost",
      locations: [
        { slug: "portland", label: "Portland", latitude: 45.52, longitude: -122.67 },
        { slug: "london", label: "London", latitude: 51.5, longitude: -0.12 },
      ],
    });
    const repaired = withRepairedDefault(cfg);
    expect(repaired.default_location).toBe("portland");
    expect(cfg.default_location).toBe("ghost");
  });

  test("deletes stale default when there are no locations", async () => {
    const { SCHEMA_VERSION, tuiConfigSchema } = await import("../../src/lib/config/schema");
    const cfg = tuiConfigSchema.parse({
      schema_version: SCHEMA_VERSION,
      default_location: "ghost",
      locations: [],
    });
    const repaired = withRepairedDefault(cfg);
    expect(repaired.default_location).toBeUndefined();
    expect("default_location" in repaired).toBe(false);
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-repair-test-"));
    tmpDirs.push(dir);
    const path = join(dir, "config.toml");
    const { saveConfig } = await import("../../src/lib/config/save");
    await saveConfig(repaired, path);
    const loaded = await loadConfig(path);
    expect(loaded.default_location).toBeUndefined();
    const text = await readFile(path, "utf8");
    expect(text).not.toContain("ghost");
    expect(text).not.toContain("default_location");
  });

  test("leaves valid default untouched", async () => {
    const { SCHEMA_VERSION, tuiConfigSchema } = await import("../../src/lib/config/schema");
    const cfg = tuiConfigSchema.parse({
      schema_version: SCHEMA_VERSION,
      default_location: "london",
      locations: [
        { slug: "portland", label: "Portland", latitude: 45.52, longitude: -122.67 },
        { slug: "london", label: "London", latitude: 51.5, longitude: -0.12 },
      ],
    });
    const repaired = withRepairedDefault(cfg);
    expect(repaired).toBe(cfg);
    expect(repaired.default_location).toBe("london");
  });

  test("leaves config with no default untouched", async () => {
    const { SCHEMA_VERSION, tuiConfigSchema } = await import("../../src/lib/config/schema");
    const cfg = tuiConfigSchema.parse({
      schema_version: SCHEMA_VERSION,
      locations: [{ slug: "portland", label: "Portland", latitude: 45.52, longitude: -122.67 }],
    });
    const repaired = withRepairedDefault(cfg);
    expect(repaired).toBe(cfg);
    expect(repaired.default_location).toBeUndefined();
  });
});

describe("stale default repair on save", () => {
  test("toggleUnits repairs stale default_location to first slug", async () => {
    const staleToml = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "ghost"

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
`;
    const dir = await makeConfigDir(staleToml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().config.default_location).toBe("ghost");
    await store.getState().toggleUnits();
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("portland");
    expect(store.getState().config.default_location).toBe("portland");
    store.getState().dispose();
  });

  test("addLocation repairs stale default_location to first slug", async () => {
    const staleToml = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "ghost"

[[locations]]
slug = "portland"
label = "Portland"
latitude = 45.5202
longitude = -122.6765
`;
    const dir = await makeConfigDir(staleToml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().config.default_location).toBe("ghost");
    const ok = await store.getState().addLocation({
      slug: "oslo",
      label: "Oslo",
      latitude: 59.91,
      longitude: 10.75,
    });
    expect(ok).toBe(true);
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("portland");
    expect(store.getState().config.default_location).toBe("portland");
    store.getState().dispose();
  });

  test("completeOnboarding repairs stale default when starting from empty locations", async () => {
    const staleEmptyToml = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "ghost"
`;
    const dir = await makeConfigDir(staleEmptyToml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    expect(store.getState().config.default_location).toBe("ghost");
    expect(store.getState().config.locations).toEqual([]);
    const ok = await store
      .getState()
      .completeOnboarding(
        { slug: "tokyo-jp", label: "Tokyo", latitude: 35.68, longitude: 139.69 },
        "metric",
      );
    expect(ok).toBe(true);
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("tokyo-jp");
    expect(loaded.default_location).not.toBe("ghost");
    store.getState().dispose();
  });

  test("moveLocation repairs stale default on save", async () => {
    const staleToml = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "ghost"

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
`;
    const dir = await makeConfigDir(staleToml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store.getState().moveLocation("london", -1);
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("london");
    store.getState().dispose();
  });

  test("deleteLocation repairs stale default when deleting non-default slug", async () => {
    const staleToml = `schema_version = 1
units = "metric"
refresh_minutes = 10
theme = "night"
default_location = "ghost"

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
slug = "oslo"
label = "Oslo"
latitude = 59.91
longitude = 10.75
`;
    const dir = await makeConfigDir(staleToml);
    const store = createStoreInstance({
      configPath: join(dir, "config.toml"),
      fetchForecast: stubFetcher(),
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    await store.getState().init();
    await store.getState().deleteLocation("oslo");
    const loaded = await loadConfig(join(dir, "config.toml"));
    expect(loaded.default_location).toBe("portland");
    store.getState().dispose();
  });
});
