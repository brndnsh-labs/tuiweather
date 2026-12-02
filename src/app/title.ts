import { stripControlChars } from "../lib/providers/http";
import { formatTemp, type Units } from "../lib/weather/format";

export const APP_TITLE = "tuiweather";

export function terminalTitle(
  locationLabel: string | undefined,
  temperatureC: number | null | undefined,
  units: Units,
): string {
  if (locationLabel === undefined || temperatureC === undefined) return APP_TITLE;
  const label = stripControlChars(locationLabel);
  const lead = temperatureC === null ? label : `${formatTemp(temperatureC, units)} ${label}`;
  return `${lead} · ${APP_TITLE}`;
}
