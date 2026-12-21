import Link from 'next/link';

/** Shown for a tenant the user is not a member of, or a screen above their role (REQ-WEB-003). */
export function NotAuthorized({ what }: { what: string }) {
  return (
    <div className="mx-auto max-w-xl p-8">
      <h1 className="mb-2 text-2xl font-semibold">Not authorized</h1>
      <p className="mb-4">You do not have access to {what}.</p>
      <Link href="/" className="underline">
        Choose a tenant
      </Link>
    </div>
  );
}
