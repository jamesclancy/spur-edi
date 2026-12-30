import { ScreenGate } from '../../../../components/screen-placeholder';
import { TraceLanding } from '../../../../components/trace/trace-landing';

export const metadata = { title: 'Trace' };

/**
 * The Trace screen without an id (section 14, WP-843, Q-090): search for an artifact or open a
 * recent inbound file. Every role may view it.
 */
export default async function TraceLandingPage({
  params,
}: {
  params: Promise<{ tenant: string }>;
}) {
  return (
    <ScreenGate tenant={(await params).tenant} path={['trace']}>
      <TraceLanding />
    </ScreenGate>
  );
}
