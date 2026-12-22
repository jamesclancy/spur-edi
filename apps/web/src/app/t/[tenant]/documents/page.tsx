import { DocumentsScreen } from '../../../../components/documents-screen';
import { ScreenGate } from '../../../../components/screen-placeholder';

export const metadata = { title: 'Documents' };

export default async function Documents({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['documents']}>
      <DocumentsScreen />
    </ScreenGate>
  );
}
