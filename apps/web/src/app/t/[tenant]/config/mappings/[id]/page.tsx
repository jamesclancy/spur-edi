import { MappingStudio } from '../../../../../../components/mappings/mapping-studio';
import { readStudioLink } from '../../../../../../lib/mappings/links';

export const metadata = { title: 'Mapping studio' };

// Section 14: the Mapping studio opens for every member, read-only below Developer (Q-151).
// `?line=<n>` and `?version=<n>` come from the Errors screen and monitoring links (CR-020).
export default async function MappingStudioPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  return <MappingStudio id={id} link={readStudioLink(await searchParams)} />;
}
