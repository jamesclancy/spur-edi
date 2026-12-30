import { Suspense } from 'react';
import { MappingList } from '../../../../../components/mappings/mapping-list';
import { scopedRefusal } from '../../../../../components/screen-placeholder';

export const metadata = { title: 'Mappings' };

// Section 14: the Mapping studio opens for every member, read-only below Developer (Q-151).
export default async function MappingsPage({ params }: { params: Promise<{ tenant: string }> }) {
  const refused = await scopedRefusal((await params).tenant, ['config', 'mappings']);
  if (refused) return refused;
  return (
    <Suspense>
      <MappingList />
    </Suspense>
  );
}
