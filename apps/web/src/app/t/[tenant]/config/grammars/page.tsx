import { Suspense } from 'react';
import { GrammarList } from '../../../../../components/grammars/grammar-list';

export const metadata = { title: 'Grammars' };

// SPEC-Q-151: grammar screens open for every member, read-only below Developer (section 15).
export default function GrammarsPage() {
  return (
    <Suspense>
      <GrammarList />
    </Suspense>
  );
}
