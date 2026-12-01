import { Placeholder } from "@/lib/placeholder";

type Params = { congress: string; type: string; number: string };

export default async function BillPage({ params }: { params: Promise<Params> }) {
  const { congress, type, number } = await params;
  return <Placeholder title={`${type.toUpperCase()} ${number} (${congress}th Congress)`} />;
}
