import { fileURLToPath } from 'node:url';

const root = (path: string) => fileURLToPath(new URL(`../../../../${path}`, import.meta.url));

export const REPO_ROOT = root('');
export const SCHEMA_PATH = root('apps/api/schema.graphql');
export const SCHEMA_CHANGES_PATH = root('apps/api/schema-changes.json');
export const CR_DIR = root('specs/cr');
/** The repository-relative path git shows the base schema at. */
export const SCHEMA_GIT_PATH = 'apps/api/schema.graphql';
