import { buildLambdaContainer } from '../aws.ts';

/**
 * Built when the module loads: once per Lambda container, reused by every invocation. Under
 * `aws` it holds the `aws` adapter set and channel registry (WP-604b, P6 note 6); under `memory`
 * it registers no channel type, as its set holds no files to deliver.
 */
export const container = buildLambdaContainer(process.env);
export const { worker } = container;
