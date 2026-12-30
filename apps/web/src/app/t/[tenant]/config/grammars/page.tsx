import { Suspense } from 'react';
import { GrammarList } from '../../../../../components/grammars/grammar-list';
import { scopedRefusal } from '../../../../../components/screen-placeholder';

export const metadata = { title: 'Grammars' };

// SPEC-Q-151: grammar screens open for every member, read-only below Developer (section 15).
export default async function GrammarsPage({ params }: { params: Promise<{ tenant: string }> }) {
  const refused = await scopedRefusal((await params).tenant, ['config', 'grammars']);
  if (refused) return refused;
  return (
    <Suspense>
      <GrammarList />
    </Suspense>
  );
}
