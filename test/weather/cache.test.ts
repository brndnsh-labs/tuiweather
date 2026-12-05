import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat as statFile,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreInstance, refreshLoopPeriodMs } from "../../src/app/store";
import { DEFAULT_CONFIG, type TuiConfig } from "../../src/lib/config/schema";
import { buildForecastUrl, OPENMETEO_PROVIDER_ID } from "../../src/lib/providers/openmeteo/client";
import { selectProvider } from "../../src/lib/providers/select";
import {
  type ForecastWindow,
  ProviderError,
  type WeatherProvider,
} from "../../src/lib/providers/types";
import {
  CACHE_SCHEMA_VERSION,
  type CacheIo,
  cachedForecast,
  cacheKey,
  cacheRoot,
  forecastWindowFor,
  ORPHAN_TTL_MS,
  sweepStaleCacheFiles,
} from "../../src/lib/weather/cache";
import type { GeoPoint, NormalizedForecast } from "../../src/lib/weather/types";
import { stubNullAirQualityFetcher } from "../helpers";

const NOW = "2026-08-24T12:00:00.000Z";
const PORTLAND: GeoPoint = { latitude: 45.5202, longitude: -122.6765 };

function makeForecast(temperatureC = 18): NormalizedForecast {
  return {
    providerId: "stub",
    location: PORTLAND,
    timezone: "America/Los_Angeles",
    utcOffsetSeconds: -7 * 3600,
    fetchedAtUtc: NOW,
    hasMinutePrecip: true,
    current: {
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
    },
    minutely15: [],
    hourly: [],
    daily: [],
  };
}

interface MemoryIo extends CacheIo {
  store: Map<string, string>;
  removed: string[];
}

function memoryIo(seed?: Map<string, string>): MemoryIo {
  const store = seed ?? new Map<string, string>();
  const removed: string[] = [];
  return {
    store,
    removed,
    async baseDir() {
      return "/memory-cache/tuiweather";
    },
    async read(key) {
      return store.get(key) ?? null;
    },
    async write(key, text) {
      store.set(key, text);
    },
    async remove(key) {
      store.delete(key);
      removed.push(key);
    },
  };
}

function stubProvider(
  handler: () => Promise<NormalizedForecast>,
  opts?: { ignoresForecastDays?: boolean },
): WeatherProvider & { calls: () => number } {
  let count = 0;
  return {
    id: "stub",
    attribution: { label: "stub", url: "https://example.test/" },
    ignoresForecastDays: opts?.ignoresForecastDays,
    getForecast(location) {
      count += 1;
      void location;
      return handler();
    },
    calls: () => count,
  };
}

const KEY = cacheKey("stub", PORTLAND.latitude, PORTLAND.longitude);

function envelopeText(fetchedAtUtc: string, forecast: NormalizedForecast): string {
  return JSON.stringify({ version: CACHE_SCHEMA_VERSION, fetchedAtUtc, forecast });
}

describe("cacheKey", () => {
  test("coordinates within 0.001 degrees share a key", () => {
    expect(cacheKey("stub", 45.5202, -122.6765)).toBe(cacheKey("stub", 45.5204, -122.6765));
  });

  test("different longitude yields a different key", () => {
    expect(cacheKey("stub", 45.5202, -122.6765)).not.toBe(cacheKey("stub", 45.5202, -121.6765));
  });

  test("provider id participates in the key and file uses .json suffix", () => {
    expect(cacheKey("openmeteo", 45.52, -122.68)).not.toBe(cacheKey("stub", 45.52, -122.68));
    expect(KEY.endsWith(".json")).toBe(true);
    expect(KEY).toMatch(/^[0-9a-f]{64}\.json$/);
  });

  test("forecast window participates in the key", () => {
    expect(cacheKey("stub", 45.5202, -122.6765, { forecastDays: 7 })).not.toBe(KEY);
    expect(cacheKey("stub", 45.5202, -122.6765, { forecastDays: 7, forecastHours: 24 })).not.toBe(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 7, forecastHours: 48 }),
    );
    expect(cacheKey("stub", 45.5202, -122.6765, { forecastDays: 7 })).toBe(
      cacheKey("stub", 45.5204, -122.6765, { forecastDays: 7 }),
    );
  });

  test("ignoresForecastDays collapses forecastDays in cacheKey while preserving forecastHours", () => {
    expect(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 }, { ignoresForecastDays: true }),
    ).toBe(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 14 }, { ignoresForecastDays: true }),
    );
    expect(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 }, { ignoresForecastDays: true }),
    ).not.toBe(
      cacheKey(
        "stub",
        45.5202,
        -122.6765,
        { forecastDays: 3, forecastHours: 24 },
        { ignoresForecastDays: true },
      ),
    );

    // Omitted or false keeps forecastDays in the key.
    expect(cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 })).not.toBe(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 14 }),
    );
    expect(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 }, { ignoresForecastDays: false }),
    ).toBe(cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 }));
    expect(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 3 }, { ignoresForecastDays: false }),
    ).not.toBe(
      cacheKey("stub", 45.5202, -122.6765, { forecastDays: 14 }, { ignoresForecastDays: false }),
    );

    // Real providers wire ignoresForecastDays per their fetch semantics.
    const openmeteo = selectProvider("openmeteo");
    expect(
      cacheKey(
        openmeteo.id,
        45.5202,
        -122.6765,
        { forecastDays: 3 },
        { ignoresForecastDays: openmeteo.ignoresForecastDays },
      ),
    ).toBe(
      cacheKey(
        openmeteo.id,
        45.5202,
        -122.6765,
        { forecastDays: 14 },
        { ignoresForecastDays: openmeteo.ignoresForecastDays },
      ),
    );

    const nws = selectProvider("nws");
    expect(
      cacheKey(
        nws.id,
        45.5202,
        -122.6765,
        { forecastDays: 3 },
        { ignoresForecastDays: nws.ignoresForecastDays },
      ),
    ).not.toBe(
      cacheKey(
        nws.id,
        45.5202,
        -122.6765,
        { forecastDays: 14 },
        { ignoresForecastDays: nws.ignoresForecastDays },
      ),
    );
  });
});

describe("forecastWindowFor", () => {
  test("extracts daily_days and hourly_hours from config", () => {
    expect(forecastWindowFor(DEFAULT_CONFIG)).toEqual({
      forecastDays: DEFAULT_CONFIG.daily_days,
      forecastHours: DEFAULT_CONFIG.hourly_hours,
    });

    const custom: TuiConfig = { ...DEFAULT_CONFIG, daily_days: 10, hourly_hours: 48 };
    expect(forecastWindowFor(custom)).toEqual({
      forecastDays: 10,
      forecastHours: 48,
    });
  });

  test("pins forecast_hours when passed to Open-Meteo buildForecastUrl", () => {
    const defaultParams = new URL(buildForecastUrl(PORTLAND, forecastWindowFor(DEFAULT_CONFIG)))
      .searchParams;
    expect(defaultParams.get("forecast_hours")).toBe(String(DEFAULT_CONFIG.hourly_hours));

    const custom: TuiConfig = { ...DEFAULT_CONFIG, daily_days: 10, hourly_hours: 36 };
    const customParams = new URL(buildForecastUrl(PORTLAND, forecastWindowFor(custom)))
      .searchParams;
    expect(customParams.get("forecast_hours")).toBe("36");
  });
});

describe("cacheRoot", () => {
  test("XDG_CACHE_HOME wins on every platform when set and non-blank", () => {
    expect(cacheRoot("linux", { XDG_CACHE_HOME: "/xdg" })).toBe("/xdg");
    expect(cacheRoot("win32", { XDG_CACHE_HOME: "C:\\xdg", LOCALAPPDATA: "C:\\lad" })).toBe(
      "C:\\xdg",
    );
  });

  test("blank XDG_CACHE_HOME falls through like unset", () => {
    expect(cacheRoot("linux", { XDG_CACHE_HOME: "   " })).toBe(join(homedir(), ".cache"));
    expect(cacheRoot("win32", { XDG_CACHE_HOME: "", LOCALAPPDATA: "C:\\lad" })).toBe("C:\\lad");
  });

  test("win32 uses LOCALAPPDATA when XDG is unset", () => {
    expect(cacheRoot("win32", { LOCALAPPDATA: "C:\\Users\\b\\AppData\\Local" })).toBe(
      "C:\\Users\\b\\AppData\\Local",
    );
  });

  test("non-win32 ignores LOCALAPPDATA", () => {
    expect(cacheRoot("linux", { LOCALAPPDATA: "C:\\lad" })).toBe(join(homedir(), ".cache"));
    expect(cacheRoot("darwin", { LOCALAPPDATA: "C:\\lad" })).toBe(join(homedir(), ".cache"));
  });

  test("win32 with both unset falls back to ~/.cache", () => {
    expect(cacheRoot("win32", {})).toBe(join(homedir(), ".cache"));
    expect(cacheRoot("win32", { LOCALAPPDATA: "  " })).toBe(join(homedir(), ".cache"));
  });
});

describe("cachedForecast", () => {
  test("fresh envelope serves the cache with zero provider calls", async () => {
    const cached = makeForecast(11);
    const io = memoryIo(new Map([[KEY, envelopeText("2026-08-24T11:55:00.000Z", cached)]]));
    const provider = stubProvider(() => Promise.resolve(makeForecast()));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(0);
    expect(result.stale).toBe(false);
    expect(result.forecast.current.temperatureC).toBe(11);
    expect(io.store.get(KEY)).toBe(envelopeText("2026-08-24T11:55:00.000Z", cached));
  });

  test.each([1, 10])(
    "ticks spaced by refreshLoopPeriodMs(%d) refetch on every tick through the real cache",
    async (maxAgeMinutes) => {
      const io = memoryIo();
      const provider = stubProvider(async () => makeForecast());
      const periodMs = refreshLoopPeriodMs(maxAgeMinutes);
      expect(periodMs).toBeGreaterThan(maxAgeMinutes * 60_000);

      for (let tick = 0; tick < 3; tick++) {
        const nowUtc = new Date(Date.parse(NOW) + tick * periodMs).toISOString();
        await cachedForecast(provider, PORTLAND, { nowUtc, maxAgeMinutes }, io);
        expect(provider.calls()).toBe(tick + 1);
      }
    },
  );

  test("maxAgeMinutes tightens freshness", async () => {
    const cached = makeForecast(11);
    const io = memoryIo(new Map([[KEY, envelopeText("2026-08-24T11:51:00.000Z", cached)]]));
    const provider = stubProvider(() => Promise.resolve(makeForecast(22)));

    await cachedForecast(provider, PORTLAND, { nowUtc: NOW, maxAgeMinutes: 5 }, io);
    expect(provider.calls()).toBe(1);

    const freshAgain = memoryIo(new Map([[KEY, envelopeText("2026-08-24T11:55:30.000Z", cached)]]));
    await cachedForecast(provider, PORTLAND, { nowUtc: NOW, maxAgeMinutes: 5 }, freshAgain);
    expect(provider.calls()).toBe(1);
  });

  test("TTL boundary is inclusive: a write-then-read round trip hits at exactly TTL and refetches one ms later", async () => {
    const io = memoryIo();
    let n = 0;
    const provider = stubProvider(async () => makeForecast(20 + ++n));
    const ttlMs = 10 * 60_000;

    await cachedForecast(provider, PORTLAND, { nowUtc: NOW, maxAgeMinutes: 10 }, io);
    expect(provider.calls()).toBe(1);

    const atBoundary = new Date(Date.parse(NOW) + ttlMs).toISOString();
    const hit = await cachedForecast(
      provider,
      PORTLAND,
      { nowUtc: atBoundary, maxAgeMinutes: 10 },
      io,
    );
    expect(hit.stale).toBe(false);
    expect(hit.forecast.current.temperatureC).toBe(21);
    expect(provider.calls()).toBe(1);

    const pastBoundary = new Date(Date.parse(NOW) + ttlMs + 1).toISOString();
    const miss = await cachedForecast(
      provider,
      PORTLAND,
      {
        nowUtc: pastBoundary,
        maxAgeMinutes: 10,
      },
      io,
    );
    expect(miss.forecast.current.temperatureC).toBe(22);
    expect(provider.calls()).toBe(2);
  });

  test("stale envelope refetches and rewrites the file", async () => {
    const staleText = envelopeText("2026-08-24T10:00:00.000Z", makeForecast(9));
    const io = memoryIo(new Map([[KEY, staleText]]));
    const fresh = makeForecast(23);
    const provider = stubProvider(() => Promise.resolve(fresh));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(result.forecast.current.temperatureC).toBe(23);
    expect(io.store.get(KEY)).toBe(envelopeText(NOW, fresh));
    expect(io.store.get(KEY)).not.toBe(staleText);
  });

  test("ProviderError falls back to an existing envelope at any age as stale:true", async () => {
    const old = makeForecast(9);
    const io = memoryIo(new Map([[KEY, envelopeText("2026-08-23T00:00:00.000Z", old)]]));
    const provider = stubProvider(() => Promise.reject(new ProviderError("upstream down", "stub")));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(true);
    expect(result.forecast).toEqual(old);
  });

  test("ProviderError with empty cache rethrows", async () => {
    const io = memoryIo();
    const provider = stubProvider(() => Promise.reject(new ProviderError("upstream down", "stub")));

    expect(cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io)).rejects.toBeInstanceOf(
      ProviderError,
    );
    expect(io.store.size).toBe(0);
  });

  test("corrupt file is removed quietly and treated as a miss", async () => {
    const io = memoryIo(new Map([[KEY, "{not json"]]));
    const fresh = makeForecast(25);
    const provider = stubProvider(() => Promise.resolve(fresh));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(result.forecast).toEqual(fresh);
    expect(io.removed).toEqual([KEY]);
    expect(JSON.parse(io.store.get(KEY) ?? "{}")).toBeTruthy();
  });

  test("envelope with malformed forecast body counts as corrupt", async () => {
    const io = memoryIo(
      new Map([[KEY, JSON.stringify({ version: CACHE_SCHEMA_VERSION, fetchedAtUtc: NOW })]]),
    );
    const provider = stubProvider(() => Promise.resolve(makeForecast(19)));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(io.removed).toEqual([KEY]);
  });

  test("envelope with a null current block counts as corrupt", async () => {
    const forecast = makeForecast() as unknown as Record<string, unknown>;
    forecast.current = null;
    const io = memoryIo(
      new Map([
        [KEY, JSON.stringify({ version: CACHE_SCHEMA_VERSION, fetchedAtUtc: NOW, forecast })],
      ]),
    );
    const provider = stubProvider(() => Promise.resolve(makeForecast(21)));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(result.forecast).toEqual(makeForecast(21));
    expect(io.removed).toEqual([KEY]);
  });

  test("envelope with an unknown condition counts as corrupt", async () => {
    const forecast = makeForecast() as unknown as Record<string, unknown>;
    (forecast.current as Record<string, unknown>).condition = "volcano";
    const io = memoryIo(
      new Map([
        [KEY, JSON.stringify({ version: CACHE_SCHEMA_VERSION, fetchedAtUtc: NOW, forecast })],
      ]),
    );
    const provider = stubProvider(() => Promise.resolve(makeForecast(22)));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(io.removed).toEqual([KEY]);
  });

  test("envelope with an unparseable fetchedAtUtc counts as corrupt", async () => {
    const io = memoryIo(
      new Map([
        [
          KEY,
          JSON.stringify({
            version: CACHE_SCHEMA_VERSION,
            fetchedAtUtc: "not-a-date",
            forecast: makeForecast(),
          }),
        ],
      ]),
    );
    const provider = stubProvider(() => Promise.resolve(makeForecast(23)));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(io.removed).toEqual([KEY]);
  });

  test("an envelope the cache wrote itself round-trips as fresh", async () => {
    const written = makeForecast(20);
    const io = memoryIo();
    io.write(KEY, envelopeText("2026-08-24T11:58:00.000Z", written));
    const provider = stubProvider(() => Promise.reject(new Error("must not be called")));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(0);
    expect(result.stale).toBe(false);
    expect(result.forecast).toEqual(written);
  });

  test("on-disk writes are atomic and use restrictive Unix permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tuiweather-cache-test-"));
    const prevCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = dir;
    try {
      const fresh = makeForecast(24);
      const provider = stubProvider(() => Promise.resolve(fresh));
      const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW });

      expect(result.stale).toBe(false);
      const files = await readdir(join(dir, "tuiweather"));
      expect(files).toEqual([KEY]);
      const stat = await statFile(join(dir, "tuiweather", KEY));
      if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o600);
      const roundTripped = await cachedForecast(
        stubProvider(() => {
          throw new Error("must not be called");
        }),
        PORTLAND,
        { nowUtc: NOW },
      );
      expect(roundTripped.forecast).toEqual(fresh);
    } finally {
      if (prevCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCacheHome;
      await rm(join(dir, "tuiweather"), { recursive: true, force: true });
    }
  });

  test("old unversioned envelope is discarded and triggers a refetch", async () => {
    const oldForecast = makeForecast(11);
    const unversioned = JSON.stringify({
      fetchedAtUtc: "2026-08-24T11:55:00.000Z",
      forecast: oldForecast,
    });
    const io = memoryIo(new Map([[KEY, unversioned]]));
    const fresh = makeForecast(23);
    const provider = stubProvider(() => Promise.resolve(fresh));

    const result = await cachedForecast(provider, PORTLAND, { nowUtc: NOW }, io);

    expect(provider.calls()).toBe(1);
    expect(result.stale).toBe(false);
    expect(result.forecast).toEqual(fresh);
    expect(io.removed).toEqual([KEY]);
    expect(JSON.parse(io.store.get(KEY) ?? "{}").version).toBe(CACHE_SCHEMA_VERSION);
  });

  test("CLI window and store options share one cache entry for the same location and config", async () => {
    const config: TuiConfig = {
      ...DEFAULT_CONFIG,
      daily_days: 10,
      hourly_hours: 36,
      locations: [
        {
          slug: "portland",
          label: "Portland",
          latitude: PORTLAND.latitude,
          longitude: PORTLAND.longitude,
        },
      ],
    };
    const io = memoryIo();
    const provider = stubProvider(async () => makeForecast(21));
    const cliWindow = forecastWindowFor(config);

    const cliResult = await cachedForecast(
      provider,
      PORTLAND,
      { maxAgeMinutes: config.refresh_minutes, nowUtc: NOW, window: cliWindow },
      io,
    );
    expect(provider.calls()).toBe(1);
    expect(cliResult.stale).toBe(false);

    let storeOpts: { maxAgeMinutes: number; window: ForecastWindow; provider?: string } | undefined;
    const store = createStoreInstance({
      fetchForecast: async (location, opts) => {
        storeOpts = opts;
        return cachedForecast(
          provider,
          location,
          { maxAgeMinutes: opts.maxAgeMinutes, nowUtc: NOW, window: opts.window },
          io,
        );
      },
      fetchAirQuality: stubNullAirQualityFetcher,
    });
    try {
      store.setState({ config });
      await store.getState().loadForecast("portland");

      expect(storeOpts).toBeDefined();
      expect(storeOpts?.window).toEqual(cliWindow);
      expect(cacheKey(provider.id, PORTLAND.latitude, PORTLAND.longitude, cliWindow)).toBe(
        cacheKey(provider.id, PORTLAND.latitude, PORTLAND.longitude, storeOpts?.window),
      );
      expect(
        cacheKey(OPENMETEO_PROVIDER_ID, PORTLAND.latitude, PORTLAND.longitude, cliWindow, {
          ignoresForecastDays: selectProvider("openmeteo").ignoresForecastDays,
        }),
      ).toBe(
        cacheKey(OPENMETEO_PROVIDER_ID, PORTLAND.latitude, PORTLAND.longitude, storeOpts?.window, {
          ignoresForecastDays: selectProvider("openmeteo").ignoresForecastDays,
        }),
      );
      expect(provider.calls()).toBe(1);
      expect(io.store.size).toBe(1);
      expect(store.getState().forecastBySlug.portland?.forecast.current.temperatureC).toBe(21);
    } finally {
      store.getState().dispose();
    }
  });

  test("cachedForecast shares an entry across forecastDays only when provider.ignoresForecastDays is true", async () => {
    const ignoringIo = memoryIo();
    const ignoringProvider = stubProvider(async () => makeForecast(21), {
      ignoresForecastDays: true,
    });

    const first = await cachedForecast(
      ignoringProvider,
      PORTLAND,
      { nowUtc: NOW, window: { forecastDays: 3, forecastHours: 24 } },
      ignoringIo,
    );
    const second = await cachedForecast(
      ignoringProvider,
      PORTLAND,
      { nowUtc: NOW, window: { forecastDays: 14, forecastHours: 24 } },
      ignoringIo,
    );

    expect(ignoringProvider.calls()).toBe(1);
    expect(ignoringIo.store.size).toBe(1);
    expect(first.stale).toBe(false);
    expect(second.stale).toBe(false);
    expect(second.forecast).toEqual(first.forecast);

    const strictIo = memoryIo();
    let temp = 10;
    const strictProvider = stubProvider(async () => makeForecast(++temp));

    await cachedForecast(
      strictProvider,
      PORTLAND,
      { nowUtc: NOW, window: { forecastDays: 3, forecastHours: 24 } },
      strictIo,
    );
    await cachedForecast(
      strictProvider,
      PORTLAND,
      { nowUtc: NOW, window: { forecastDays: 14, forecastHours: 24 } },
      strictIo,
    );

    expect(strictProvider.calls()).toBe(2);
    expect(strictIo.store.size).toBe(2);
  });
});

describe("sweepStaleCacheFiles", () => {
  async function makeSweepIo(dir: string): Promise<CacheIo> {
    await mkdir(dir, { recursive: true });
    return {
      async baseDir() {
        return dir;
      },
      async read(key) {
        try {
          return await readFile(join(dir, key), "utf8");
        } catch {
          return null;
        }
      },
      async write(key, text) {
        await writeFile(join(dir, key), text, "utf8");
      },
      async remove(key) {
        await rm(join(dir, key), { force: true });
      },
    };
  }

  test("removes orphaned json older than TTL and keeps fresh entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "tuiweather-sweep-test-"));
    const dir = join(root, "tuiweather");
    const io = await makeSweepIo(dir);
    const nowMs = Date.parse(NOW);
    try {
      await io.write("old.json", JSON.stringify({ stale: true }));
      await io.write("fresh.json", JSON.stringify({ fresh: true }));
      await utimes(
        join(dir, "old.json"),
        new Date(nowMs - ORPHAN_TTL_MS - 1000),
        new Date(nowMs - ORPHAN_TTL_MS - 1000),
      );
      await utimes(join(dir, "fresh.json"), new Date(nowMs), new Date(nowMs));

      await sweepStaleCacheFiles(io, nowMs);

      expect(await io.read("old.json")).toBeNull();
      expect(await io.read("fresh.json")).not.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ignores non-json files and does not throw when dir is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "tuiweather-sweep-test-"));
    const dir = join(root, "tuiweather");
    const io = await makeSweepIo(dir);
    const nowMs = Date.parse(NOW);
    try {
      await io.write("keep.json", JSON.stringify({ ok: true }));
      await utimes(join(dir, "keep.json"), new Date(nowMs), new Date(nowMs));
      await writeFile(join(dir, "notes.txt"), "do not delete", "utf8");
      await utimes(
        join(dir, "notes.txt"),
        new Date(nowMs - ORPHAN_TTL_MS - 5000),
        new Date(nowMs - ORPHAN_TTL_MS - 5000),
      );

      await sweepStaleCacheFiles(io, nowMs);

      expect(await io.read("keep.json")).not.toBeNull();
      expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("do not delete");

      const missingIo: CacheIo = {
        async baseDir() {
          return join(root, "does-not-exist");
        },
        async read() {
          return null;
        },
        async write() {},
        async remove() {},
      };
      await expect(sweepStaleCacheFiles(missingIo, nowMs)).resolves.toBeUndefined();

      const throwingBaseIo: CacheIo = {
        async baseDir() {
          throw new Error("boom");
        },
        async read() {
          return null;
        },
        async write() {},
        async remove() {},
      };
      await expect(sweepStaleCacheFiles(throwingBaseIo, nowMs)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("boundary is strict: file exactly at TTL is kept", async () => {
    const root = await mkdtemp(join(tmpdir(), "tuiweather-sweep-test-"));
    const dir = join(root, "tuiweather");
    const io = await makeSweepIo(dir);
    const nowMs = Date.parse(NOW);
    try {
      await io.write("edge.json", "{}");
      await utimes(
        join(dir, "edge.json"),
        new Date(nowMs - ORPHAN_TTL_MS),
        new Date(nowMs - ORPHAN_TTL_MS),
      );
      await sweepStaleCacheFiles(io, nowMs);
      expect(await io.read("edge.json")).not.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
