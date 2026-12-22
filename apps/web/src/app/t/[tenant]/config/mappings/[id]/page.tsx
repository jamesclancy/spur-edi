import { MappingStudio } from '../../../../../../components/mappings/mapping-studio';

export const metadata = { title: 'Mapping studio' };

// Section 14: the Mapping studio opens for every member, read-only below Developer (Q-151).
export default async function MappingStudioPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <MappingStudio id={id} />;
}
