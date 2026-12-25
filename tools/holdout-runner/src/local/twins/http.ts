import type { Fetch } from '../api.ts';
import type { TwinDrivers } from './driver.ts';
import { createHttpInDriver } from './http-in.ts';
import { createHttpOutDriver } from './http-out.ts';

export interface HttpTwinOptions {
  /** Base URL of the partner-simulator HTTP twin (`SPUR_HOLDOUT_HTTP_TWIN_URL`). */
  twinUrl: string;
  fetch?: Fetch;
}

/** The `http-in` and `http-out` drivers (WP-314d), to add to the default drivers. */
export function httpTwinDrivers(options: HttpTwinOptions): TwinDrivers {
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  return {
    'http-in': (context) => createHttpInDriver(context, fetchOption),
    'http-out': () => createHttpOutDriver({ twinUrl: options.twinUrl, ...fetchOption }),
  };
}
