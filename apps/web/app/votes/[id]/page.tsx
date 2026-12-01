import { Placeholder } from "@/lib/placeholder";

export default async function VotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Placeholder title={`Vote ${id}`} />;
}
