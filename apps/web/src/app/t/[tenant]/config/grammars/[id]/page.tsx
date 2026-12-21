import { GrammarEditor } from '../../../../../../components/grammars/grammar-editor';

export const metadata = { title: 'Grammar' };

// SPEC-Q-151: grammar screens open for every member, read-only below Developer (section 15).
export default async function GrammarEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <GrammarEditor id={id} />;
}
