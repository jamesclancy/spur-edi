import { Suspense } from 'react';
import { MappingList } from '../../../../../components/mappings/mapping-list';

export const metadata = { title: 'Mappings' };

// Section 14: the Mapping studio opens for every member, read-only below Developer (Q-151).
export default function MappingsPage() {
  return (
    <Suspense>
      <MappingList />
    </Suspense>
  );
}
