import { type BundleManifest, buildBundleArchive, SPUR_ID_NAMESPACE } from '@spur/domain';
import { v5 as uuidv5 } from 'uuid';
import { type KitOptions, kitContent } from './kit.ts';

// The starter kit bundle (WP-909 deliverable 3): the domain's bundle writer with scope `selected`,
// so an import never deletes, and a fixed bundle id and export time, so two builds of the same
// sources give the same bytes.

export const KIT_NAME = 'spur-starter-kit';
/** Raise it when the kit's content changes, so the bundle id changes with it. */
export const KIT_VERSION = '1';
/** UUIDv5 of the kit name and version. */
export const KIT_BUNDLE_ID = uuidv5(`${KIT_NAME}@${KIT_VERSION}`, SPUR_ID_NAMESPACE);
export const KIT_EXPORTED_AT = '2026-12-31T00:00:00.000Z';
/** The archive the build writes, under the package's dist/. */
export const KIT_ARCHIVE_NAME = `${KIT_NAME}.zip`;

/** The kit's bundle archive and its manifest. */
export function buildStarterKit(options: KitOptions = {}): {
  bytes: Uint8Array;
  manifest: BundleManifest;
} {
  return buildBundleArchive(kitContent(options), {
    bundleId: KIT_BUNDLE_ID,
    sourceTenant: 'starter-kit',
    sourceEnv: 'starter-kit',
    exportedAt: KIT_EXPORTED_AT,
    scope: 'selected',
  });
}
