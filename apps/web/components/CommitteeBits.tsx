import Link from "next/link";
import type { Leader, Leaders, RosterMember } from "@/lib/committee-view";

/** A member's name, linked to their page, with their party and state ("R-AL", "I*-ME"). */
export function MemberName({ m, chamber = false }: { m: RosterMember; chamber?: boolean }) {
  return (
    <>
      <Link href={`/members/${m.bioguideId}`}>{m.name}</Link>{" "}
      <span className="pp">
        {m.label}
        {chamber && m.chamber ? ` · ${m.chamber === "senate" ? "Senate" : "House"}` : ""}
      </span>
    </>
  );
}

function LeaderText({ leader, missing }: { leader: Leader | null; missing: string }) {
  if (!leader) return <span className="note">{missing}</span>;
  return (
    <>
      {leader.label}: <MemberName m={leader.member} />
    </>
  );
}

/** "Chair: {name} R-OH · Ranking Member: {name} D-MD". */
export function LeaderLine({ leaders }: { leaders: Leaders }) {
  if (!leaders.chair && !leaders.ranking) return <span className="note">No chair or ranking member listed</span>;
  return (
    <>
      <LeaderText leader={leaders.chair} missing="No chair listed" />
      {" · "}
      <LeaderText leader={leaders.ranking} missing="No ranking member listed" />
    </>
  );
}
