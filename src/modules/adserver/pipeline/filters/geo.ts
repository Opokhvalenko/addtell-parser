/** Items targeted at this geo plus the untargeted ones; no geo (or an empty one) keeps all. */
export function filterGeo<T extends { geo?: string[] | null }>(items: T[], geo?: string): T[] {
  if (!geo) return items;
  return items.filter((item) => !item.geo?.length || item.geo.includes(geo));
}
