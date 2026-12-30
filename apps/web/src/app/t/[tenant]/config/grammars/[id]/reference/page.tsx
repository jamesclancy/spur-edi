import { GrammarReference } from '../../../../../../../components/grammars/grammar-reference';
import { scopedRefusal } from '../../../../../../../components/screen-placeholder';

export const metadata = { title: 'Grammar reference' };

// REQ-GRM-019: open to every role that can view grammars, shared packs included (Q-151).
export default async function GrammarReferencePage({
  params,
}: {
  params: Promise<{ tenant: string; id: string }>;
}) {
  const { tenant, id } = await params;
  const refused = await scopedRefusal(tenant, ['config', 'grammars']);
  if (refused) return refused;
  return <GrammarReference id={id} />;
}
