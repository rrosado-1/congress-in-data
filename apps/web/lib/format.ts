const TZ = "America/New_York";

/** "Jan 16" (Eastern). */
export function shortDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }).format(new Date(iso));
}

/** "Thursday, Jan 16, 2025, 11:00 AM ET". */
export function longDateTime(iso: string): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric", year: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(d);
  return `${day}, ${time} ET`;
}

/** "Dec 1, 2026, 3:12 PM ET". */
export function stampTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) + " ET";
}

export function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

export function chamberName(chamber: string): string {
  return chamber === "senate" ? "Senate" : "House";
}

/** "H.R. 30" from "119-hr-30". */
export function billLabel(billId: string): string {
  const [, type, number] = billId.split("-");
  const names: Record<string, string> = {
    hr: "H.R.", s: "S.", hres: "H.Res.", sres: "S.Res.", hjres: "H.J.Res.", sjres: "S.J.Res.", hconres: "H.Con.Res.", sconres: "S.Con.Res.",
  };
  return `${names[type ?? ""] ?? type?.toUpperCase()} ${number}`;
}

/** congress.gov page for a bill, e.g. https://www.congress.gov/bill/119th-congress/house-bill/30 */
export function billUrl(billId: string): string | null {
  const [congress, type, number] = billId.split("-");
  const paths: Record<string, string> = {
    hr: "house-bill", s: "senate-bill", hres: "house-resolution", sres: "senate-resolution",
    hjres: "house-joint-resolution", sjres: "senate-joint-resolution", hconres: "house-concurrent-resolution", sconres: "senate-concurrent-resolution",
  };
  const path = paths[type ?? ""];
  return path && congress && number ? `https://www.congress.gov/bill/${ordinal(Number(congress))}-congress/${path}/${number}` : null;
}
