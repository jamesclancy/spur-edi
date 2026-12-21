import { getMe } from '../../../server/graphql';

/** The user's membership in the tenant with this slug, or undefined when they have none. */
export async function membershipFor(slug: string) {
  const me = await getMe();
  return { me, membership: me.memberships.find((m) => m.tenant.slug === slug) };
}
