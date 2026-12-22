// Adding and editing mapping test cases (WP-528, REQ-API-005, REQ-SCR-011): the context fixture
// is checked before anything is sent, each chosen file is staged through `createUpload` and its
// presigned PUT, and `upsertMappingTestCase` then references the returned keys.
import { z } from 'zod';
import { stageUpload, type UploadDeps } from '../uploads';

/** Q-016, Q-227: the fixture is a JSON object; its keys are checked by the API. */
const ctxFixtureSchema = z.record(z.string(), z.unknown());

export type FixtureResult =
  { ok: true; value: Record<string, unknown> } | { ok: false; message: string };

/** Parses the fixture text; an empty text is `{}`. */
export function parseCtxFixture(text: string): FixtureResult {
  if (text.trim() === '') return { ok: true, value: {} };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `The context fixture is not valid JSON: ${(e as Error).message}` };
  }
  const parsed = ctxFixtureSchema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: 'The context fixture must be a JSON object.' };
}

export type TestFilePurpose = 'MAPPING_TEST_INPUT' | 'MAPPING_TEST_EXPECTED';

export interface TestCaseForm {
  id?: string;
  mappingId: string;
  name: string;
  ctxFixture: string;
  input?: File | null;
  expected?: File | null;
}

export interface TestCaseInput {
  id?: string;
  mappingId: string;
  name: string;
  ctxFixture: Record<string, unknown>;
  inputUploadKey?: string;
  expectedUploadKey?: string;
}

export interface SaveTestCaseDeps<R> {
  createUpload: (
    purpose: TestFilePurpose,
    filename: string,
  ) => ReturnType<UploadDeps['createUpload']>;
  put: UploadDeps['put'];
  upsert: (input: TestCaseInput) => Promise<R>;
}

/**
 * Validates the fixture, stages the chosen files and upserts the case. Returns the fixture error
 * without sending anything when the fixture is invalid. An edit without a new file keeps the
 * case's file (the input omits the key).
 */
export async function saveTestCase<R>(
  form: TestCaseForm,
  deps: SaveTestCaseDeps<R>,
): Promise<{ ok: true; result: R } | { ok: false; message: string }> {
  const fixture = parseCtxFixture(form.ctxFixture);
  if (!fixture.ok) return fixture;
  const name = form.name.trim();
  if (name === '') return { ok: false, message: 'The test case needs a name.' };
  const stage = async (file: File | null | undefined, purpose: TestFilePurpose) =>
    file && file.size > 0
      ? stageUpload({
          file,
          filename: file.name,
          createUpload: (filename) => deps.createUpload(purpose, filename),
          put: deps.put,
        })
      : undefined;
  const inputUploadKey = await stage(form.input, 'MAPPING_TEST_INPUT');
  const expectedUploadKey = await stage(form.expected, 'MAPPING_TEST_EXPECTED');
  const result = await deps.upsert({
    ...(form.id ? { id: form.id } : {}),
    mappingId: form.mappingId,
    name,
    ctxFixture: fixture.value,
    ...(inputUploadKey ? { inputUploadKey } : {}),
    ...(expectedUploadKey ? { expectedUploadKey } : {}),
  });
  return { ok: true, result };
}
