import { GrammarReference } from '../../../../../../../components/grammars/grammar-reference';

export const metadata = { title: 'Grammar reference' };

// REQ-GRM-019: open to every role that can view grammars, shared packs included (Q-151).
export default async function GrammarReferencePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <GrammarReference id={id} />;
}
