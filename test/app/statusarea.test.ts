import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { createElement } from "react";
import { deleteArmLine, errorBoxLine, Spinner } from "../../src/app/components/StatusArea";
import { displayWidth } from "../../src/lib/weather/format";
import { buildPalette } from "../../src/theme/palette";
import { ThemeContext } from "../../src/theme/tokens";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("deleteArmLine", () => {
  test("leaves an ASCII label that fits the budget untouched", () => {
    const line = deleteArmLine("Portland", 40);
    expect(line).toBe("press d again to delete Portland");
    expect(displayWidth(line)).toBeLessThanOrEqual(39);
  });

  test("truncates by cells even when the code-unit count is under budget", () => {
    const line = deleteArmLine("Portland", 32);
    expect(line.endsWith("…")).toBe(true);
    expect(displayWidth(line)).toBeLessThanOrEqual(31);
  });

  test("stays inside the width budget for a CJK/emoji label", () => {
    const line = deleteArmLine("東京Tokyo・City🌆", 32);
    expect(displayWidth(line)).toBeLessThanOrEqual(31);
  });

  test("stays inside the width budget when most of the room is wide glyphs", () => {
    const line = deleteArmLine("☔".repeat(30), 32);
    expect(displayWidth(line)).toBeLessThanOrEqual(31);
  });

  test("truncating with an ellipsis never splits a surrogate pair", () => {
    for (const label of ["🏙️".repeat(30), "東京🌆".repeat(10), "☔".repeat(30)]) {
      const line = deleteArmLine(label, 32);
      expect(LONE_SURROGATE.test(line)).toBe(false);
    }
  });

  test("an undefined width leaves the full line untouched", () => {
    expect(deleteArmLine("東京Tokyo・City🌆", undefined)).toBe(
      "press d again to delete 東京Tokyo・City🌆",
    );
  });
});

describe("errorBoxLine", () => {
  const LONG = "openmeteo request failed: upstream timed out after 10000ms while fetching forecast";

  test("truncates to width minus the two border cells and one spare column", () => {
    const line = errorBoxLine(LONG, 48);
    expect(line.endsWith("…")).toBe(true);
    expect(displayWidth(line)).toBe(45);
  });

  test("leaves a line that already fits untouched", () => {
    expect(errorBoxLine("press r to retry", 48)).toBe("press r to retry");
  });

  test("clamps the budget to one cell on a degenerate width", () => {
    expect(displayWidth(errorBoxLine(LONG, 0))).toBe(1);
    expect(displayWidth(errorBoxLine(LONG, 2))).toBe(1);
  });

  test("an undefined width leaves the full text untouched", () => {
    expect(errorBoxLine(LONG, undefined)).toBe(LONG);
  });

  test("stays inside the budget and never splits a surrogate pair for wide glyphs", () => {
    for (const text of ["東京🌆".repeat(20), "☔".repeat(60), "🏙️".repeat(40)]) {
      const line = errorBoxLine(text, 48);
      expect(displayWidth(line)).toBeLessThanOrEqual(45);
      expect(LONE_SURROGATE.test(line)).toBe(false);
    }
  });
});

describe("Spinner", () => {
  test("renders with the palette accent as its fg, not the default", async () => {
    const colors = { ...buildPalette("night", true, "dark", null), accent: "#ff00ff" };
    for (const reducedMotion of [true, false]) {
      const setup = await testRender(
        createElement(
          ThemeContext.Provider,
          { value: colors },
          createElement(Spinner, { reducedMotion }),
        ),
        { width: 10, height: 2 },
      );
      try {
        await setup.flush();
        const spans = setup
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .filter((span) => span.text.trim().length > 0);
        expect(spans.length).toBeGreaterThan(0);
        for (const span of spans) {
          const [r, g, b] = span.fg.toInts();
          expect([r, g, b]).toEqual([255, 0, 255]);
        }
      } finally {
        await setup.renderer.destroy();
      }
    }
  });
});
