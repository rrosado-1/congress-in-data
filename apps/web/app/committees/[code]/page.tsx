import { Placeholder } from "@/lib/placeholder";

export default async function CommitteePage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <Placeholder title={`Committee ${code}`} />;
}
