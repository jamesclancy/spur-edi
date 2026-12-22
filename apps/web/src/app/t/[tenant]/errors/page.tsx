import { ErrorsScreen } from '../../../../components/errors-screen';
import { ScreenGate } from '../../../../components/screen-placeholder';

export const metadata = { title: 'Errors' };

export default async function Errors({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['errors']}>
      <ErrorsScreen />
    </ScreenGate>
  );
}
