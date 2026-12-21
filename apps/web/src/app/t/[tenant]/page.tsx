import { ScreenPlaceholder } from '../../../components/screen-placeholder';

export const metadata = { title: 'Dashboard' };

export default async function Dashboard({ params }: { params: Promise<{ tenant: string }> }) {
  return <ScreenPlaceholder tenant={(await params).tenant} path={[]} />;
}
