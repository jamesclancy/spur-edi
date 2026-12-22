import { RunsScreen } from '../../../../components/runs-screen';
import { ScreenGate } from '../../../../components/screen-placeholder';

export const metadata = { title: 'Runs' };

export default async function Runs({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['runs']}>
      <RunsScreen />
    </ScreenGate>
  );
}
