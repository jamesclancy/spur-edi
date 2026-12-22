import { OutboundScreen } from '../../../../components/outbound-screen';
import { ScreenGate } from '../../../../components/screen-placeholder';

export const metadata = { title: 'Outbound' };

export default async function Outbound({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['outbound']}>
      <OutboundScreen />
    </ScreenGate>
  );
}
