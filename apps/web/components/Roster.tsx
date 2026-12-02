"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { STATE_NAMES } from "@/lib/states";

export interface RosterMember {
  id: string;
  name: string;
  label: string;
  state: string;
  position: "yea" | "nay" | "present" | "not_voting";
}

const LABEL = { yea: "Yea", nay: "Nay", present: "Present", not_voting: "Not voting" } as const;
const CLASS = { yea: "y", nay: "n", present: "v", not_voting: "v" } as const;
const FILTERS = [
  ["all", "All"],
  ["yea", "Yea"],
  ["nay", "Nay"],
  ["other", "Did not vote"],
] as const;

/** Every member's position on one vote, filterable by position and searchable by name or state. */
export function Roster({ members }: { members: RosterMember[] }) {
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return members
      .filter((m) => filter === "all" || (filter === "other" ? m.position === "present" || m.position === "not_voting" : m.position === filter))
      .filter((m) => !needle || `${m.name} ${m.state} ${STATE_NAMES[m.state] ?? ""}`.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [members, filter, q]);

  return (
    <>
      <div className="controls" style={{ margin: "10px 0 8px" }}>
        <div className="chips" role="group" aria-label="Filter by position">
          {FILTERS.map(([value, label]) => (
            <button key={value} type="button" className="chip" aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search name or state" aria-label="Search members" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div style={{ maxHeight: 520, overflow: "auto" }}>
        {shown.length ? (
          shown.map((m) => (
            <Link key={m.id} className="mrow" href={`/members/${m.id}`}>
              <span>
                <span className="nm">{m.name}</span> <span className="pp">{m.label}</span>
              </span>
              <span className={`pos ${CLASS[m.position]}`}>{LABEL[m.position]}</span>
            </Link>
          ))
        ) : (
          <p className="note">No members match.</p>
        )}
      </div>
    </>
  );
}
