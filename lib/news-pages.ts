/**
 * Which Notion pages may become news days.
 *
 * The site and the newsletter must show the same five stories. On
 * 1-7 December 2026 a stray routine created a second page for the same
 * date shortly after the newsletter went out; the query sorted on date
 * only, so the later page replaced the mailed one on the site.
 *
 * Rules: pages marked "Fejlet" are never shown, and when several pages
 * share a date the one created first wins (that is the page the
 * newsletter was sent from).
 */
export type NewsPageRef = {
  id: string;
  created_time?: string;
  properties: Record<
    string,
    { date?: { start: string } | null; select?: { name: string } | null }
  >;
};

export function pickNewsPages<T extends NewsPageRef>(
  pages: T[],
  limit: number
): T[] {
  const byDate = new Map<string, T>();
  for (const page of pages) {
    const iso = page.properties["Dato"]?.date?.start;
    if (!iso) continue;
    if (page.properties["Status"]?.select?.name === "Fejlet") continue;
    const kept = byDate.get(iso);
    if (!kept || (page.created_time ?? "") < (kept.created_time ?? "")) {
      byDate.set(iso, page);
    }
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .slice(0, limit)
    .map(([, page]) => page);
}
