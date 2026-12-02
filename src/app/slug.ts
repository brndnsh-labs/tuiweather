export function slugifyCandidate(
  name: string,
  admin1: string | undefined,
  countryCode: string | undefined,
): string {
  const raw = `${name}${admin1 ? `-${admin1}` : ""}-${countryCode ?? ""}`;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "location";
}

export function uniqueSlug(base: string, existing: readonly string[]): string {
  if (!existing.includes(base)) return base;
  let n = 2;
  while (existing.includes(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
