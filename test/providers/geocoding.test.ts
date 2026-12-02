import { afterEach, describe, expect, test } from "bun:test";
import { buildLocationEntry } from "../../src/features/search/SearchOverlay";
import {
  buildGeocodingUrl,
  parseGeocodingResponse,
  searchLocations,
} from "../../src/lib/providers/openmeteo/geocoding";
import { ProviderError } from "../../src/lib/providers/types";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockResponds(payload: string, status: number): void {
  globalThis.fetch = (() =>
    Promise.resolve(new Response(payload, { status }))) as unknown as typeof fetch;
}

async function captureProviderError(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw new Error(`expected ProviderError, got: ${String(error)}`);
  }
  throw new Error("expected promise to reject with ProviderError");
}

const BODY = {
  results: [
    {
      id: 4930956,
      name: "Boston",
      latitude: 42.35843,
      longitude: -71.05977,
      country: "United States",
      country_code: "US",
      admin1: "Massachusetts",
      population: 667137,
    },
    { id: 1234567, name: "Nowhere", latitude: 0.5, longitude: 0.5 },
  ],
  generationtime_ms: 0.52,
};

const HOSTILE_BODY = {
  results: [
    {
      id: 3025557,
      name: "Toulouse\u001b]0;pwn\u0007-le-comte",
      latitude: 43.6045,
      longitude: 1.4442,
      country: "France\u0007",
      country_code: "FR\u001b\u009b",
      admin1: "Occitanie\u001b[31m",
      admin2: "Gers\u001b",
      timezone: "Europe/Paris\u009d0;pwn\u009c",
    },
  ],
  generationtime_ms: 0.4,
};

describe("buildGeocodingUrl", () => {
  test("targets the geocoding endpoint with language and format pinned", () => {
    const url = buildGeocodingUrl("Reykjavík", 3);
    expect(url.startsWith("https://geocoding-api.open-meteo.com/v1/search?")).toBe(true);
    const params = new URL(url).searchParams;
    expect(params.get("name")).toBe("Reykjavík");
    expect(params.get("count")).toBe("3");
    expect(params.get("language")).toBe("en");
    expect(params.get("format")).toBe("json");
  });

  test("defaults the count to 8", () => {
    expect(new URL(buildGeocodingUrl("oslo")).searchParams.get("count")).toBe("8");
  });
});

describe("parseGeocodingResponse", () => {
  test("maps results and leaves optional fields undefined", () => {
    const results = parseGeocodingResponse(BODY);
    expect(results.length).toBe(2);
    expect(results[0]?.name).toBe("Boston");
    expect(results[0]?.admin1).toBe("Massachusetts");
    expect(results[0]?.timezone).toBeUndefined();
    expect(results[1]?.country).toBeUndefined();
  });

  test("returns an empty array when there are no results", () => {
    expect(parseGeocodingResponse({ generationtime_ms: 0.1 })).toEqual([]);
  });

  test("throws a typed ProviderError carrying the API reason", () => {
    let caught: unknown;
    try {
      parseGeocodingResponse({ error: true, reason: "name is too short" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    if (caught instanceof ProviderError) {
      expect(caught.providerId).toBe("openmeteo");
      expect(caught.message).toBe("openmeteo geocoding failed (HTTP 200): name is too short");
    }
  });

  test("unified shape omits reason when absent", () => {
    let caught: unknown;
    try {
      parseGeocodingResponse({ error: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    if (caught instanceof ProviderError) {
      expect(caught.message).toBe("openmeteo geocoding failed (HTTP 200)");
    }
  });

  test("uses custom status when provided", () => {
    let caught: unknown;
    try {
      parseGeocodingResponse({ error: true, reason: "bad" }, 400);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    if (caught instanceof ProviderError) {
      expect(caught.message).toBe("openmeteo geocoding failed (HTTP 400): bad");
    }
  });

  test("strips control characters from a hostile API reason", () => {
    let caught: unknown;
    try {
      parseGeocodingResponse({
        error: true,
        reason: "\u001b]0;pwned\u0007 bad name",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    if (caught instanceof ProviderError) {
      expect(caught.message.includes("\u001b")).toBe(false);
      expect(caught.message.includes("\u0007")).toBe(false);
      expect(caught.message).toContain("bad name");
      expect(caught.message).toBe("openmeteo geocoding failed (HTTP 200): ]0;pwned bad name");
    }
  });

  test("rejects malformed payloads", () => {
    expect(() => parseGeocodingResponse({})).toThrow(ProviderError);
    expect(() => parseGeocodingResponse({ results: "nope", generationtime_ms: 1 })).toThrow(
      ProviderError,
    );
  });
});

describe("searchLocations error mapping", () => {
  test("rejects an HTTP 200 body carrying the API error shape with the sanitized reason", async () => {
    mockResponds(JSON.stringify({ error: true, reason: "daily limit exceeded" }), 200);
    const error = await captureProviderError(searchLocations("berlin"));
    expect(error.providerId).toBe("openmeteo");
    expect(error.message).toContain("200");
    expect(error.message).toContain("daily limit exceeded");
    expect(error.message).toContain("openmeteo geocoding failed (HTTP 200)");
    expect(error.message).not.toContain("schema validation");
  });

  test("strips control characters from a 200 error body", async () => {
    mockResponds(JSON.stringify({ error: true, reason: "\u001b]0;pwned\u0007 bad" }), 200);
    const error = await captureProviderError(searchLocations("berlin"));
    expect(error.message.includes("\u001b")).toBe(false);
    expect(error.message.includes("\u0007")).toBe(false);
    expect(error.message).toContain("bad");
  });
});

describe("searchLocations network cause suffix", () => {
  test("appends the sanitized network cause when fetch rejects with an inner cause", async () => {
    globalThis.fetch = (() =>
      Promise.reject(
        new TypeError("fetch failed", {
          cause: new Error("getaddrinfo ENOTFOUND geocoding-api.open-meteo.com"),
        }),
      )) as unknown as typeof fetch;
    const error = await captureProviderError(searchLocations("berlin"));
    expect(error.message).toBe(
      "openmeteo geocoding request failed before an HTTP response: getaddrinfo ENOTFOUND geocoding-api.open-meteo.com",
    );
  });

  test("omits the suffix when the network cause is empty", async () => {
    globalThis.fetch = (() =>
      Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const error = await captureProviderError(searchLocations("berlin"));
    expect(error.message).toBe("openmeteo geocoding request failed before an HTTP response");
  });

  test("sanitizes control chars and caps a hostile network cause", async () => {
    const hostile = `${"\u001b]0;pwned\u0007\n".repeat(10)}${"x".repeat(500)}`;
    globalThis.fetch = (() =>
      Promise.reject(
        new TypeError("fetch failed", { cause: new Error(hostile) }),
      )) as unknown as typeof fetch;
    const error = await captureProviderError(searchLocations("berlin"));
    expect(error.message.includes("\u001b")).toBe(false);
    expect(error.message.includes("\u0007")).toBe(false);
    expect(error.message.includes("\n")).toBe(false);
    expect(error.message.length).toBeLessThan(300);
  });
});

describe("searchLocations name sanitization", () => {
  test("strips terminal control characters from geocoder-supplied names on the success path", async () => {
    mockResponds(JSON.stringify(HOSTILE_BODY), 200);
    const [host] = await searchLocations("toulouse");
    expect(host).toEqual({
      id: 3025557,
      name: "Toulouse]0;pwn-le-comte",
      latitude: 43.6045,
      longitude: 1.4442,
      country: "France",
      country_code: "FR",
      admin1: "Occitanie[31m",
      admin2: "Gers",
      timezone: "Europe/Paris0;pwn",
    });
    for (const value of Object.values(host ?? {})) {
      if (typeof value !== "string") continue;
      for (const ch of value) {
        const code = ch.codePointAt(0) ?? 0;
        expect(code <= 0x1f || (code >= 0x7f && code <= 0x9f)).toBe(false);
      }
    }
  });

  test("parseGeocodingResponse strips C0 and C1 from all string fields and buildLocationEntry yields control-free label without admin1", () => {
    const [withoutAdmin1, withAdmin1] = parseGeocodingResponse({
      results: [
        {
          id: 3413829,
          name: "Reykjavík\u009b[31m",
          latitude: 64.1466,
          longitude: -21.9426,
          country: "Iceland\u0080\u009f",
          country_code: "IS\u001b]0;pwn\u0007\u009d\u009c",
          admin2: "Capital\u0090",
          timezone: "Atlantic/Reykjavik\u001b\u009b",
        },
        {
          id: 3448439,
          name: "São Paulo\u0007",
          latitude: -23.5505,
          longitude: -46.6333,
          country: "Brazil\u009b",
          country_code: "BR\u0080",
          admin1: "São Paulo\u001b\u009d",
          admin2: "São Paulo\u007f\u009f",
          timezone: "America/Sao_Paulo\u009c",
        },
      ],
      generationtime_ms: 0.3,
    });
    expect(withoutAdmin1).toEqual({
      id: 3413829,
      name: "Reykjavík[31m",
      latitude: 64.1466,
      longitude: -21.9426,
      country: "Iceland",
      country_code: "IS]0;pwn",
      admin2: "Capital",
      timezone: "Atlantic/Reykjavik",
    });
    expect(withAdmin1).toEqual({
      id: 3448439,
      name: "São Paulo",
      latitude: -23.5505,
      longitude: -46.6333,
      country: "Brazil",
      country_code: "BR",
      admin1: "São Paulo",
      admin2: "São Paulo",
      timezone: "America/Sao_Paulo",
    });
    expect(withoutAdmin1).toBeDefined();
    if (!withoutAdmin1) return;
    const entry = buildLocationEntry(withoutAdmin1, []);
    expect(entry.label).toBe("Reykjavík[31m, IS]0;pwn");
    for (const ch of entry.label) {
      const code = ch.codePointAt(0) ?? 0;
      expect(code <= 0x1f || (code >= 0x7f && code <= 0x9f)).toBe(false);
    }
  });

  test("passes legitimate names through byte-identical", async () => {
    mockResponds(JSON.stringify(BODY), 200);
    const results = await searchLocations("boston");
    expect(results).toEqual(BODY.results);
  });
});

describe("searchLocations redirect policy", () => {
  function respondsFrom(finalUrl: string, payload: string): void {
    globalThis.fetch = (() => {
      const res = new Response(payload, { status: 200 });
      Object.defineProperty(res, "url", { value: finalUrl });
      return Promise.resolve(res);
    }) as unknown as typeof fetch;
  }

  test('passes redirect: "error" to fetch', async () => {
    let init: RequestInit | undefined;
    globalThis.fetch = ((_input: unknown, options?: RequestInit) => {
      init = options;
      return Promise.resolve(new Response(JSON.stringify(BODY), { status: 200 }));
    }) as unknown as typeof fetch;
    await searchLocations("boston");
    expect(init?.redirect).toBe("error");
  });

  test("surfaces a Bun redirect rejection as redirected off-origin without leaking the URL", async () => {
    globalThis.fetch = (() =>
      Promise.reject(
        new TypeError(
          'UnexpectedRedirect fetching "https://geocoding-api.open-meteo.com/v1/search?name=boston"',
        ),
      )) as unknown as typeof fetch;
    const error = await captureProviderError(searchLocations("boston"));
    expect(error.message).toBe("openmeteo geocoding redirected off-origin");
    expect(error.message).not.toContain("http");
    expect(error.message).not.toContain("?");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  test("surfaces a nested Node redirect cause as redirected off-origin", async () => {
    globalThis.fetch = (() =>
      Promise.reject(
        new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
      )) as unknown as typeof fetch;
    const error = await captureProviderError(searchLocations("boston"));
    expect(error.message).toBe("openmeteo geocoding redirected off-origin");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  test("rejects a response from a different origin", async () => {
    respondsFrom("https://evil.example/v1/search", JSON.stringify(BODY));
    const error = await captureProviderError(searchLocations("boston"));
    expect(error.message).toContain("redirected off-origin");
  });

  test("rejects a response downgraded to http", async () => {
    respondsFrom("http://geocoding-api.open-meteo.com/v1/search", JSON.stringify(BODY));
    const error = await captureProviderError(searchLocations("boston"));
    expect(error.message).toContain("redirected off-origin");
  });

  test("accepts a response whose url matches the request origin", async () => {
    respondsFrom("https://geocoding-api.open-meteo.com/v1/search?x=1", JSON.stringify(BODY));
    expect(await searchLocations("boston")).toEqual(BODY.results);
  });
});
