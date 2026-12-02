import type { GeoPoint, NormalizedForecast } from "../../weather/types";
import { causeSuffix, errorReason, httpError, readJsonCapped } from "../http";
import { ProviderError } from "../types";
import { normalizeForecast } from "./normalize";
import { apiErrorBodySchema, forecastResponseSchema, MAX_REASON_CHARS } from "./schemas";

export const OPENMETEO_PROVIDER_ID = "openmeteo";

const DEFAULT_FORECAST_ENDPOINT = "https://api.open-meteo.com/v1/forecast";
const TIMEOUT_MS = 10_000;

/**
 * Daily block depth is fixed, not driven by `daily_days` — the UI pages through this fixed
 * pool (see DailyList's DAILY_PAGE_SIZE) rather than re-fetching a wider window on demand.
 */
const DAILY_FORECAST_DAYS = 14;

const CURRENT_VARIABLES = [
  "temperature_2m",
  "relative_humidity_2m",
  "apparent_temperature",
  "is_day",
  "weather_code",
  "pressure_msl",
  "wind_speed_10m",
  "wind_direction_10m",
  "wind_gusts_10m",
  "dew_point_2m",
] as const;

const MINUTELY_VARIABLES = ["precipitation", "precipitation_probability"] as const;

const HOURLY_VARIABLES = [
  "temperature_2m",
  "relative_humidity_2m",
  "apparent_temperature",
  "precipitation",
  "precipitation_probability",
  "weather_code",
  "wind_speed_10m",
  "wind_direction_10m",
  "wind_gusts_10m",
  "uv_index",
  "visibility",
  "is_day",
] as const;

const DAILY_VARIABLES = [
  "weather_code",
  "temperature_2m_max",
  "temperature_2m_min",
  "precipitation_sum",
  "precipitation_probability_max",
  "sunrise",
  "sunset",
  "wind_speed_10m_max",
] as const;

export interface ForecastOptions {
  /** Accepted for shape-compatibility with ForecastWindow; ignored — see DAILY_FORECAST_DAYS. */
  forecastDays?: number;
  forecastHours?: number;
  pastMinutely15?: number;
  forecastMinutely15?: number;
}

/**
 * Testing hook for hermetic runs (CI smoke serves a recorded fixture from
 * localhost). Production never sets this; the default endpoint applies.
 */
export function forecastEndpoint(): string {
  const override = process.env.TUIWEATHER_OPENMETEO_FORECAST_URL?.trim();
  return override === undefined || override === "" ? DEFAULT_FORECAST_ENDPOINT : override;
}

export function buildForecastUrl(location: GeoPoint, opts: ForecastOptions = {}): string {
  const params = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    current: CURRENT_VARIABLES.join(","),
    minutely_15: MINUTELY_VARIABLES.join(","),
    hourly: HOURLY_VARIABLES.join(","),
    daily: DAILY_VARIABLES.join(","),
    timezone: "auto",
    timeformat: "iso8601",
    forecast_days: String(DAILY_FORECAST_DAYS),
    past_minutely_15: String(opts.pastMinutely15 ?? 8),
    forecast_minutely_15: String(opts.forecastMinutely15 ?? 12),
  });
  if (opts.forecastHours !== undefined) {
    params.set("forecast_hours", String(opts.forecastHours));
  }
  return `${forecastEndpoint()}?${params.toString()}`;
}

function httpErrorFor(status: number, body: unknown): ProviderError {
  return httpError(status, body, {
    label: "forecast",
    providerId: OPENMETEO_PROVIDER_ID,
    schema: apiErrorBodySchema,
    maxChars: MAX_REASON_CHARS,
  });
}

function isRedirectRejection(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (cause.message.toLowerCase().includes("redirect")) return true;
  const inner = (cause as Error & { cause?: unknown }).cause;
  if (inner instanceof Error) return inner.message.toLowerCase().includes("redirect");
  if (typeof inner === "string") return inner.toLowerCase().includes("redirect");
  return false;
}

export function assertSameOrigin(res: Response, requestUrl: string, label: string): void {
  if (!res.url) return;
  let sameOrigin = false;
  try {
    sameOrigin = new URL(res.url).origin === new URL(requestUrl).origin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin) {
    throw new ProviderError(`openmeteo ${label} redirected off-origin`, OPENMETEO_PROVIDER_ID);
  }
}

export async function fetchOpenMeteo(
  requestUrl: string,
  label: string,
  timeoutMs = TIMEOUT_MS,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(requestUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (cause) {
    if (isRedirectRejection(cause)) {
      throw new ProviderError(
        `openmeteo ${label} redirected off-origin`,
        OPENMETEO_PROVIDER_ID,
        cause,
      );
    }
    throw new ProviderError(
      `openmeteo ${label} request failed before an HTTP response${causeSuffix(cause)}`,
      OPENMETEO_PROVIDER_ID,
      cause,
    );
  }
  assertSameOrigin(res, requestUrl, label);
  return res;
}

export async function fetchForecast(
  location: GeoPoint,
  opts: ForecastOptions = {},
): Promise<NormalizedForecast> {
  const requestUrl = buildForecastUrl(location, opts);
  const res = await fetchOpenMeteo(requestUrl, "forecast");

  let body: unknown;
  try {
    body = await readJsonCapped(res, {
      providerId: OPENMETEO_PROVIDER_ID,
      label: "forecast",
    });
  } catch (cause) {
    if (cause instanceof ProviderError) throw cause;
    throw new ProviderError(
      `openmeteo forecast returned a non-JSON body (HTTP ${res.status})`,
      OPENMETEO_PROVIDER_ID,
      cause,
    );
  }

  if (!res.ok || errorReason(body, apiErrorBodySchema) !== undefined) {
    throw httpErrorFor(res.status, body);
  }

  const parsed = forecastResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new ProviderError(
      `openmeteo forecast response failed schema validation (HTTP ${res.status})`,
      OPENMETEO_PROVIDER_ID,
      parsed.error,
    );
  }
  return normalizeForecast(parsed.data, location);
}
