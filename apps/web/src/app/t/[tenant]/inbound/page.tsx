import { InboundScreen } from '../../../../components/inbound-screen';
import { ScreenGate } from '../../../../components/screen-placeholder';

export const metadata = { title: 'Inbound' };

export default async function Inbound({ params }: { params: Promise<{ tenant: string }> }) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['inbound']}>
      <InboundScreen />
    </ScreenGate>
  );
}
