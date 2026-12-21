import { ScreenPlaceholder } from '../../../../components/screen-placeholder';
import { screenForPath } from '../../../../lib/nav';

type Props = { params: Promise<{ tenant: string; path: string[] }> };

export async function generateMetadata({ params }: Props) {
  return { title: screenForPath((await params).path)?.title ?? 'Not found' };
}

export default async function ScreenPage({ params }: Props) {
  const { tenant, path } = await params;
  return <ScreenPlaceholder tenant={tenant} path={path} />;
}
