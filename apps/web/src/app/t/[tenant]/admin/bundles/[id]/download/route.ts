import { BundleDownloadQuery } from '../../../../../../../lib/admin-documents';
import { bundleDownload } from '../../../../../../../lib/bundle-download';
import { serverQuery } from '../../../../../../../server/graphql';

/** Presigns and redirects to one config bundle (REQ-API-005); the API audits the read. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ tenant: string; id: string }> },
): Promise<Response> {
  const { tenant, id } = await params;
  return bundleDownload(id, () => serverQuery(BundleDownloadQuery, {}, { tenant }));
}
