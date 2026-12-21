import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getMe } from '../server/graphql';

export const metadata = { title: 'Choose a tenant' };

/** `/` goes to the user's only tenant, or lists their tenants (REQ-WEB-003). */
export default async function Home() {
  const me = await getMe();
  const [only, ...more] = me.memberships;
  if (only && more.length === 0) redirect(`/t/${only.tenant.slug}`);
  return (
    <main id="main" className="mx-auto max-w-xl p-8">
      <h1 className="mb-4 text-2xl font-semibold">Choose a tenant</h1>
      {me.memberships.length === 0 ? (
        <p>Your account is not a member of any tenant yet. Ask an administrator to invite you.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {me.memberships.map((m) => (
            <li key={m.tenant.id}>
              <Link href={`/t/${m.tenant.slug}`} className="underline">
                {m.tenant.name}
              </Link>{' '}
              <span className="text-fg-muted">({m.role.toLowerCase()})</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
