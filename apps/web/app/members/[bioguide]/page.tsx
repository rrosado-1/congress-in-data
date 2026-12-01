import { Placeholder } from "@/lib/placeholder";

export default async function MemberPage({ params }: { params: Promise<{ bioguide: string }> }) {
  const { bioguide } = await params;
  return <Placeholder title={`Member ${bioguide}`} />;
}
