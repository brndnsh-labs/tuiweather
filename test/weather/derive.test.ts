import { describe, expect, test } from "bun:test";
import {
  deriveNowcast,
  describeNowcast,
  localDateAtOffset,
  precipGlyph,
  todayDailyPoint,
  todayPrecipWindow,
  upcomingPrecipBuckets,
  upcomingPrecipSeries,
  WET_MM,
} from "../../src/lib/weather/derive";
import type { DailyPoint, NormalizedForecast, PrecipInterval } from "../../src/lib/weather/types";

const DAY = "2026-08-24";
const MIN = 60_000;

function instant(hhmm: string): string {
  return `${DAY}T${hhmm}:00.000Z`;
}

function buckets(specs: Array<[endLabel: string, precipMm: number]>): PrecipInterval[] {
  return specs.map(([endLabel, precipMm]) => {
    const endUtc = instant(endLabel);
    const startUtc = new Date(Date.parse(endUtc) - 15 * MIN).toISOString();
    return { startUtc, endUtc, precipMm, probabilityPct: null };
  });
}

function forecast(minutely15: PrecipInterval[], hasMinutePrecip = true): NormalizedForecast {
  return {
    providerId: "openmeteo",
    location: { latitude: 45.52, longitude: -122.68 },
    timezone: "UTC",
    utcOffsetSeconds: 0,
    fetchedAtUtc: instant("14:00"),
    hasMinutePrecip,
    current: {
      timeUtc: instant("14:00"),
      temperatureC: 18,
      apparentC: 17.5,
      humidityPct: 62,
      condition: "rain",
      windSpeedKmh: 12,
      windDirectionDeg: 270,
      windGustKmh: null,
      pressureHpa: 1013,
      dewPointC: null,
      visibilityM: null,
      uvIndex: null,
      isDay: true,
    },
    minutely15,
    hourly: [],
    daily: [],
  };
}

describe("WET_MM", () => {
  test("wet threshold is 0.03 mm per 15-minute bucket", () => {
    expect(WET_MM).toBe(0.03);
  });
});

describe("deriveNowcast truth table", () => {
  test("case 1: wet bucket containing now is wet-NOW (stopping), never starting", () => {
    const f = forecast(
      buckets([
        ["13:45", 0],
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0],
      ]),
    );
    const n = deriveNowcast(f, instant("14:12"));
    expect(n).toEqual({ kind: "stopping", endsInMin: 3 });
    expect(n.kind).not.toBe("starting");
    expect(describeNowcast(n)).toBe("Rain stopping in 3 min");
  });

  test("case 2: dry now, next wet bucket [15:00,15:15) anchors startsInMin=48 at its START", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0],
        ["14:30", 0],
        ["14:45", 0],
        ["15:15", 0.5],
      ]),
    );
    const n = deriveNowcast(f, instant("14:12"));
    expect(n).toEqual({ kind: "starting", startsInMin: 48, intensity: "heavy" });
    expect(describeNowcast(n)).toBe("Heavy rain starting in 48 min");
  });

  test("case 3: two-bucket wet stretch [14:00,14:30) with dry follower stops in 18 min", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0.3],
        ["14:45", 0],
      ]),
    );
    const n = deriveNowcast(f, instant("14:12"));
    expect(n).toEqual({ kind: "stopping", endsInMin: 18 });
    expect(describeNowcast(n)).toBe("Rain stopping in 18 min");
  });

  test("case 4: wet now reaching the end of known data is ongoing with null end", () => {
    const singleBucket = forecast(buckets([["14:15", 0.2]]));
    const nA = deriveNowcast(singleBucket, instant("14:12"));
    expect(nA).toEqual({ kind: "ongoing", endsInMin: null, horizonMin: 3, intensity: "moderate" });
    expect(describeNowcast(nA)).toBe("Rain for at least 3 min");

    const twoTrailingBuckets = forecast(
      buckets([
        ["14:15", 0.2],
        ["14:30", 0.3],
      ]),
    );
    expect(deriveNowcast(twoTrailingBuckets, instant("14:20"))).toEqual({
      kind: "ongoing",
      endsInMin: null,
      horizonMin: 10,
      intensity: "moderate",
    });
  });

  test("ongoing horizon reflects remaining series minutes and expires at series end", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0],
        ["14:30", 0.2],
        ["14:45", 0.3],
      ]),
    );
    const n = deriveNowcast(f, instant("14:20"));
    expect(n).toEqual({ kind: "ongoing", endsInMin: null, horizonMin: 25, intensity: "moderate" });
    expect(describeNowcast(n)).toBe("Rain for at least 25 min");

    const f15 = forecast(
      buckets([
        ["14:15", 0],
        ["14:30", 0.5],
      ]),
    );
    const n15 = deriveNowcast(f15, instant("14:15"));
    expect(n15).toEqual({ kind: "ongoing", endsInMin: null, horizonMin: 15, intensity: "heavy" });
    expect(describeNowcast(n15)).toBe("Rain for at least 15 min");

    expect(deriveNowcast(f15, instant("14:30"))).toEqual({ kind: "dry" });
  });

  test("case 5: no wet buckets anywhere is dry", () => {
    const allDry = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.02],
        ["14:30", 0],
      ]),
    );
    expect(deriveNowcast(allDry, instant("14:12"))).toEqual({ kind: "dry" });
    expect(deriveNowcast(forecast([]), instant("14:12"))).toEqual({ kind: "dry" });
    expect(describeNowcast({ kind: "dry" })).toBe("Dry");
  });

  test("case 6a: now before the first known bucket is dry even if rain follows", () => {
    const f = forecast(buckets([["14:15", 0.5]]));
    expect(deriveNowcast(f, instant("13:50"))).toEqual({ kind: "dry" });
  });

  test("case 6b: now after the last known bucket is dry", () => {
    const trailingOnly = forecast(buckets([["14:15", 0.5]]));
    expect(deriveNowcast(trailingOnly, instant("14:20"))).toEqual({ kind: "dry" });

    const withTail = forecast(
      buckets([
        ["14:15", 0.5],
        ["14:30", 0],
        ["14:45", 0],
      ]),
    );
    expect(deriveNowcast(withTail, instant("14:20"))).toEqual({ kind: "dry" });
  });
});

describe("deriveNowcast rules", () => {
  test("buckets are sorted defensively; shuffled input matches sorted result", () => {
    const ordered = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0],
      ]),
    );
    const shuffled = forecast([...ordered.minutely15].reverse());
    const fromOrdered = deriveNowcast(ordered, instant("14:05"));
    expect(deriveNowcast(shuffled, instant("14:05"))).toEqual(fromOrdered);
    expect(fromOrdered.kind).toBe("stopping");
  });

  test("gaps between buckets count as dry and terminate a stretch", () => {
    const f = forecast(
      buckets([
        ["14:15", 0.2],
        ["15:00", 0],
        ["15:15", 0.3],
      ]),
    );
    const n = deriveNowcast(f, instant("14:12"));
    expect(n).toEqual({ kind: "stopping", endsInMin: 3 });
  });

  test("WET_MM boundary is inclusive", () => {
    const exactlyWet = forecast(buckets([["14:15", 0.03]]));
    expect(deriveNowcast(exactlyWet, instant("14:10")).kind).toBe("ongoing");

    const justBelow = forecast(buckets([["14:15", 0.029]]));
    expect(deriveNowcast(justBelow, instant("14:10")).kind).toBe("dry");
  });

  test("intensity bands on an upcoming bucket: <0.1 light, <0.4 moderate, else heavy", () => {
    const startingWith = (precipMm: number) =>
      deriveNowcast(
        forecast(
          buckets([
            ["14:00", 0],
            ["14:30", precipMm],
          ]),
        ),
        instant("14:00"),
      );

    expect(startingWith(0.09)).toMatchObject({
      kind: "starting",
      startsInMin: 15,
      intensity: "light",
    });
    expect(startingWith(0.1)).toMatchObject({ kind: "starting", intensity: "moderate" });
    expect(startingWith(0.39)).toMatchObject({ kind: "starting", intensity: "moderate" });
    expect(startingWith(0.4)).toMatchObject({ kind: "starting", intensity: "heavy" });
  });
});

describe("precipGlyph", () => {
  test("boundary table: below WET_MM is dry floor, then light/moderate/heavy bands", () => {
    expect(precipGlyph(0)).toBe("▁");
    expect(precipGlyph(0.029)).toBe("▁");
    expect(precipGlyph(WET_MM)).toBe("▃");
    expect(precipGlyph(0.031)).toBe("▃");
    expect(precipGlyph(0.099)).toBe("▃");
    expect(precipGlyph(0.1)).toBe("▅");
    expect(precipGlyph(0.399)).toBe("▅");
    expect(precipGlyph(0.4)).toBe("█");
    expect(precipGlyph(2.5)).toBe("█");
  });
});

describe("upcomingPrecipSeries", () => {
  test("starts at the bucket whose [start,end) contains now, in time order", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0.5],
        ["14:45", 0],
      ]),
    );
    // Bucket labeled 14:15 spans [14:00,14:15) and contains 14:12.
    expect(upcomingPrecipSeries(f, instant("14:12"))).toEqual([0.2, 0.5, 0]);
  });

  test("drops buckets that have fully elapsed by now", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0.5],
      ]),
    );
    // At 14:20 the containing bucket is the one labeled 14:30 ([14:15,14:30)).
    expect(upcomingPrecipSeries(f, instant("14:20"))).toEqual([0.5]);
  });

  test("empty when now is outside the data window on either side", () => {
    const f = forecast(buckets([["14:15", 0.5]]));
    expect(upcomingPrecipSeries(f, instant("13:50"))).toEqual([]);
    expect(upcomingPrecipSeries(f, instant("14:15"))).toEqual([]);
    expect(upcomingPrecipSeries(forecast([]), instant("14:12"))).toEqual([]);
  });

  test("sorts shuffled input defensively like deriveNowcast", () => {
    const ordered = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0.7],
      ]),
    );
    const shuffled = forecast([...ordered.minutely15].reverse());
    expect(upcomingPrecipSeries(shuffled, instant("14:05"))).toEqual([0.2, 0.7]);
  });
});

describe("upcomingPrecipBuckets", () => {
  test("returns full buckets — endUtc and probability alongside mm — same window as upcomingPrecipSeries", () => {
    const f = forecast(
      buckets([
        ["14:00", 0],
        ["14:15", 0.2],
        ["14:30", 0.5],
      ]),
    );
    expect(upcomingPrecipBuckets(f, instant("14:12"))).toEqual([
      { startUtc: instant("14:00"), endUtc: instant("14:15"), precipMm: 0.2, probabilityPct: null },
      { startUtc: instant("14:15"), endUtc: instant("14:30"), precipMm: 0.5, probabilityPct: null },
    ]);
  });

  test("preserves probabilityPct when the fixture carries it", () => {
    const f = forecast([
      {
        startUtc: instant("14:00"),
        endUtc: instant("14:15"),
        precipMm: 0.2,
        probabilityPct: 62,
      },
      {
        startUtc: instant("14:15"),
        endUtc: instant("14:30"),
        precipMm: 0.5,
        probabilityPct: 80,
      },
    ]);
    expect(upcomingPrecipBuckets(f, instant("14:05")).map((b) => b.probabilityPct)).toEqual([
      62, 80,
    ]);
  });

  test("empty when now is outside the data window", () => {
    const f = forecast(buckets([["14:15", 0.5]]));
    expect(upcomingPrecipBuckets(f, instant("13:50"))).toEqual([]);
    expect(upcomingPrecipBuckets(f, instant("14:15"))).toEqual([]);
  });
});

describe("hasMinutePrecip capability", () => {
  test("false → unavailable regardless of buckets", () => {
    expect(deriveNowcast(forecast([], false), instant("14:12"))).toEqual({ kind: "unavailable" });
    expect(deriveNowcast(forecast(buckets([["14:15", 0.5]]), false), instant("14:12"))).toEqual({
      kind: "unavailable",
    });
    expect(describeNowcast({ kind: "unavailable" })).toBe("Nowcast unavailable");
  });

  test("true + empty buckets → dry (honest no-coverage)", () => {
    expect(deriveNowcast(forecast([], true), instant("14:12"))).toEqual({ kind: "dry" });
  });
});

describe("describeNowcast strings", () => {
  test("starting word map and any-minute branch", () => {
    expect(describeNowcast({ kind: "starting", startsInMin: 9, intensity: "light" })).toBe(
      "Light rain starting in 9 min",
    );
    expect(describeNowcast({ kind: "starting", startsInMin: 4, intensity: "moderate" })).toBe(
      "Rain starting in 4 min",
    );
    expect(describeNowcast({ kind: "starting", startsInMin: 2, intensity: "heavy" })).toBe(
      "Heavy rain starting in 2 min",
    );
    expect(describeNowcast({ kind: "starting", startsInMin: 0, intensity: "light" })).toBe(
      "Light rain starting any minute",
    );
  });

  test("stopping and ongoing variants", () => {
    expect(describeNowcast({ kind: "stopping", endsInMin: 7 })).toBe("Rain stopping in 7 min");
    expect(
      describeNowcast({ kind: "ongoing", endsInMin: null, horizonMin: 42, intensity: "heavy" }),
    ).toBe("Rain for at least 42 min");
    expect(
      describeNowcast({ kind: "ongoing", endsInMin: 5, horizonMin: 10, intensity: "heavy" }),
    ).toBe("Rain stopping in 5 min");
  });
});

describe("todayPrecipWindow", () => {
  test("returns first contiguous stretch including the bucket containing now, summing its buckets", () => {
    const f = forecast(
      buckets([
        ["14:15", 0.5],
        ["14:30", 0.2],
        ["14:45", 0],
        ["15:30", 0.9],
      ]),
    );
    expect(todayPrecipWindow(f, instant("14:12"))).toEqual({
      startUtc: instant("14:00"),
      endUtc: instant("14:30"),
      totalMm: 0.5 + 0.2,
    });
  });

  test("includes rain in the bucket containing now", () => {
    const containingRain = forecast(buckets([["14:15", 0.5]]));
    expect(todayPrecipWindow(containingRain, instant("14:12"))).toEqual({
      startUtc: instant("14:00"),
      endUtc: instant("14:15"),
      totalMm: 0.5,
    });

    const noRainAtAll = forecast(buckets([["14:15", 0]]));
    expect(todayPrecipWindow(noRainAtAll, instant("14:12"))).toBeNull();
  });

  test("rain only in the bucket containing now returns that bucket's window", () => {
    const f = forecast(buckets([["14:30", 0.7]]));
    expect(todayPrecipWindow(f, instant("14:20"))).toEqual({
      startUtc: instant("14:15"),
      endUtc: instant("14:30"),
      totalMm: 0.7,
    });
  });

  test("stretch terminates where a dry bucket follows", () => {
    const f = forecast(
      buckets([
        ["15:00", 0.3],
        ["15:15", 0.1],
        ["15:30", 0],
        ["15:45", 0.8],
      ]),
    );
    const w = todayPrecipWindow(f, instant("14:12"));
    expect(w?.startUtc).toBe(instant("14:45"));
    expect(w?.endUtc).toBe(instant("15:15"));
    expect(w?.totalMm).toBeCloseTo(0.4);
  });
});

function dailyPoint(dateLocal: string, overrides: Partial<DailyPoint> = {}): DailyPoint {
  return {
    dateLocal,
    condition: "clear",
    tempMinC: 10,
    tempMaxC: 22,
    precipSumMm: 0,
    precipProbabilityMaxPct: 0,
    sunriseUtc: `${dateLocal}T13:00:00.000Z`,
    sunsetUtc: `${dateLocal}T02:00:00.000Z`,
    windSpeedMaxKmh: 12,
    ...overrides,
  };
}

describe("localDateAtOffset", () => {
  test("shifts UTC instants by positive and negative offsets across midnight", () => {
    expect(localDateAtOffset("2026-08-24T18:29:59.999Z", 5.5 * 3600)).toBe("2026-08-24");
    expect(localDateAtOffset("2026-08-24T18:30:00.000Z", 5.5 * 3600)).toBe("2026-08-25");
    expect(localDateAtOffset("2026-08-25T06:59:59.999Z", -7 * 3600)).toBe("2026-08-24");
    expect(localDateAtOffset("2026-08-25T07:00:00.000Z", -7 * 3600)).toBe("2026-08-25");
  });

  test("returns null for invalid timestamps or non-finite offsets", () => {
    expect(localDateAtOffset("not-a-date", 0)).toBeNull();
    expect(localDateAtOffset("2026-08-24T12:00:00.000Z", Number.NaN)).toBeNull();
    expect(localDateAtOffset("2026-08-24T12:00:00.000Z", Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("todayDailyPoint", () => {
  test("resolves the matching local-date entry across midnight rollover when daily[0] is yesterday", () => {
    const yesterday = dailyPoint("2026-08-24", { tempMinC: 5, tempMaxC: 15 });
    const today = dailyPoint("2026-08-25", { tempMinC: 12, tempMaxC: 26 });
    const tomorrow = dailyPoint("2026-08-26", { tempMinC: 14, tempMaxC: 28 });
    const f: NormalizedForecast = {
      ...forecast([]),
      utcOffsetSeconds: -7 * 3600,
      daily: [yesterday, today, tomorrow],
    };

    expect(todayDailyPoint(f, "2026-08-25T07:30:00.000Z")).toBe(today);
    expect(todayDailyPoint(f, "2026-08-25T06:59:59.000Z")).toBe(yesterday);
  });

  test("falls back to daily[0] when no entry matches the local date or timestamp is invalid", () => {
    const stale = dailyPoint("2026-08-23", { tempMinC: 7, tempMaxC: 18 });
    const next = dailyPoint("2026-08-24", { tempMinC: 9, tempMaxC: 20 });
    const f: NormalizedForecast = {
      ...forecast([]),
      utcOffsetSeconds: 0,
      daily: [stale, next],
    };

    expect(todayDailyPoint(f, "2026-08-25T12:00:00.000Z")).toBe(stale);
    expect(todayDailyPoint(f, "invalid")).toBe(stale);
  });

  test("returns undefined when daily is empty", () => {
    expect(todayDailyPoint(forecast([]), "2026-08-24T12:00:00.000Z")).toBeUndefined();
  });
});
