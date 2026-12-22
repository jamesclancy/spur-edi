import Link from 'next/link';

/** An unknown id on a config item path: a not-found state with a way back (Q-140). */
export function ItemNotFound({ what, listHref }: { what: string; listHref: string }) {
  return (
    <div className="flex flex-col gap-2">
      <h1 className="text-2xl font-semibold">{what} not found</h1>
      <p className="text-fg-muted">
        No {what.toLowerCase()} has this id in this tenant. It may never have existed.
      </p>
      <p>
        <Link className="underline" href={listHref}>
          Back to the list
        </Link>
      </p>
    </div>
  );
}
