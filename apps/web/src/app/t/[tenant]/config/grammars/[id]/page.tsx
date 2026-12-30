import { GrammarEditor } from '../../../../../../components/grammars/grammar-editor';
import { scopedRefusal } from '../../../../../../components/screen-placeholder';

export const metadata = { title: 'Grammar' };

// SPEC-Q-151: grammar screens open for every member, read-only below Developer (section 15).
export default async function GrammarEditorPage({
  params,
}: {
  params: Promise<{ tenant: string; id: string }>;
}) {
  const { tenant, id } = await params;
  const refused = await scopedRefusal(tenant, ['config', 'grammars']);
  if (refused) return refused;
  return <GrammarEditor id={id} />;
}
