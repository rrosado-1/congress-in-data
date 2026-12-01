import type { Metadata } from "next";
import { Placeholder } from "@/lib/placeholder";

export const metadata: Metadata = { title: "Votes" };

export default function VotesPage() {
  return <Placeholder title="Roll call votes" />;
}
