import { DashboardScreen } from '../../../components/dashboard-screen';
import { ScreenGate } from '../../../components/screen-placeholder';

export const metadata = { title: 'Dashboard' };

export default async function Dashboard({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={[]}>
      <DashboardScreen />
    </ScreenGate>
  );
}
