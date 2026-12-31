// The scripted MCP client of `mcp` steps (CR-093 section 5, WP-837b): no assistant, one tool call
// per server process. It starts the stdio MCP server, initialises it with protocol version
// 2025-11-25 (the one `apps/mcp` speaks), declares form elicitation only when the step answers
// it, lists the tools, calls the step's tool once and stops the server.
//
// ADR-013 condition 3 keeps the MCP SDK inside `apps/mcp`, so this is a small JSON-RPC 2.0 client
// of the stdio framing (one JSON message per line). Nothing it reads is printed: the server's
// stderr is dropped, and errors name what failed and codes only.
import { spawn } from 'node:child_process';
import { type McpLaunch, SetupError } from './target.ts';

export const MCP_PROTOCOL_VERSION = '2025-11-25';
/** How long one step's server may take from start to the tool's result. */
export const MCP_CALL_TIMEOUT_MS = 60_000;
/** How long the server has to exit after its input closes, before it is killed. */
const EXIT_GRACE_MS = 2_000;
/**
 * Longest line (one JSON-RPC message) read from the server: a payload tool's result holds at most
 * 256 KiB of text (CR-094), so this leaves room for escaping; a longer line fails the step.
 */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** Most pages of `tools/list` read. */
const MAX_TOOL_PAGES = 20;

export type Elicitation = 'accept' | 'decline' | 'unsupported';

/** What one call came to. Text and data stay in memory; the step reads codes and fields. */
export type McpOutcome =
  /** The server does not list the tool for this credential, so it was not called. */
  | { kind: 'unlisted' }
  /** A JSON-RPC error answered the call. */
  | { kind: 'rpc-error'; code: number }
  /** The tool's result: its text content joined, and whether it is an error. */
  | { kind: 'result'; isError: boolean; text: string };

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The answer to a form elicitation the step accepts: each boolean field ticked, and each other
 * field its default where the form gives one. `apps/mcp` asks for exactly one box, `confirm`.
 */
export function acceptContent(params: unknown): Record<string, unknown> {
  const schema = isObject(params) ? params.requestedSchema : undefined;
  const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : {};
  const content: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(properties)) {
    if (!isObject(field)) continue;
    if (field.type === 'boolean') content[name] = true;
    else if (field.default !== undefined) content[name] = field.default;
  }
  return content;
}

/** Calls `tool` once on a fresh stdio server started by `launch`. */
export async function callTool(
  launch: McpLaunch,
  tool: string,
  args: Record<string, unknown>,
  options: {
    elicitation: Elicitation;
    timeoutMs?: number;
    signal?: AbortSignal | undefined;
    maxLineBytes?: number;
  },
): Promise<McpOutcome> {
  const child = spawn(launch.command, [...launch.args], {
    env: { ...launch.env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map<number, (message: RpcMessage) => void>();
  let nextId = 1;
  let failed: SetupError | undefined;
  let fail: (error: SetupError) => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    fail = (error) => {
      failed ??= error;
      reject(failed);
    };
  });
  failure.catch(() => {});
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      fail(new SetupError(`the MCP server exited before it answered (exit ${code ?? 'signal'})`));
      resolve(code);
    });
    child.once('error', () => {
      fail(new SetupError('the MCP server did not start'));
      resolve(null);
    });
  });
  child.stdin.on('error', () => {});
  const write = (message: Record<string, unknown>): void => {
    if (child.stdin.writable)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const answerServer = (message: RpcMessage): void => {
    const { id, method } = message;
    if (method === 'elicitation/create' && options.elicitation !== 'unsupported') {
      const result =
        options.elicitation === 'accept'
          ? { action: 'accept', content: acceptContent(message.params) }
          : { action: 'decline' };
      write({ id, result });
    } else if (method === 'ping') {
      write({ id, result: {} });
    } else {
      write({ id, error: { code: -32601, message: 'Method not found' } });
    }
  };
  const onLine = (line: string): void => {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (!isObject(message)) return;
    if (typeof message.method === 'string') {
      // A request of the server has an id; a notification has none and needs no answer.
      if (message.id !== undefined && message.id !== null) answerServer(message);
      return;
    }
    if (typeof message.id === 'number') {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  };
  // Lines split by hand, so a server that never ends a line cannot grow memory without bound.
  const maxLine = options.maxLineBytes ?? MAX_LINE_BYTES;
  let partial: Buffer[] = [];
  let partialBytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    if (failed !== undefined) return;
    let rest = chunk;
    for (let at = rest.indexOf(10); at !== -1; at = rest.indexOf(10)) {
      const piece = rest.subarray(0, at);
      if (partialBytes + piece.length > maxLine) break;
      onLine(Buffer.concat([...partial, piece]).toString('utf8'));
      partial = [];
      partialBytes = 0;
      rest = rest.subarray(at + 1);
    }
    partial.push(rest);
    partialBytes += rest.length;
    if (partialBytes > maxLine) {
      partial = [];
      partialBytes = 0;
      fail(new SetupError(`the MCP server wrote a message over ${maxLine} bytes`));
    }
  });
  const request = (method: string, params: Record<string, unknown>): Promise<RpcMessage> => {
    const id = nextId++;
    const answered = new Promise<RpcMessage>((resolve) => pending.set(id, resolve));
    write({ id, method, params });
    return Promise.race([answered, failure]);
  };

  const timeoutMs = options.timeoutMs ?? MCP_CALL_TIMEOUT_MS;
  const timer = setTimeout(
    () =>
      fail(new SetupError(`the MCP server did not answer within ${timeoutMs / 1000} s (TIMEOUT)`)),
    timeoutMs,
  );
  const onAbort = () => fail(new SetupError('the scenario session closed (SESSION_CLOSED)'));
  options.signal?.addEventListener('abort', onAbort);
  try {
    if (options.signal?.aborted === true) onAbort();
    const capabilities = options.elicitation === 'unsupported' ? {} : { elicitation: { form: {} } };
    const init = await request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities,
      clientInfo: { name: 'spur-holdout', version: '1.0.0' },
    });
    if (!isObject(init.result)) throw new SetupError('the MCP server refused to initialise');
    write({ method: 'notifications/initialized' });
    const listed = new Set<string>();
    let cursor: unknown;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const list = await request('tools/list', cursor === undefined ? {} : { cursor });
      const result = isObject(list.result) ? list.result : undefined;
      if (result === undefined || !Array.isArray(result.tools)) {
        throw new SetupError('the MCP server did not list its tools');
      }
      for (const t of result.tools)
        if (isObject(t) && typeof t.name === 'string') listed.add(t.name);
      cursor = result.nextCursor;
      if (typeof cursor !== 'string' || cursor === '') break;
    }
    if (!listed.has(tool)) return { kind: 'unlisted' };
    const answer = await request('tools/call', { name: tool, arguments: args });
    if (isObject(answer.error)) {
      const code = answer.error.code;
      return { kind: 'rpc-error', code: typeof code === 'number' ? code : 0 };
    }
    const result = isObject(answer.result) ? answer.result : {};
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .filter((c): c is { type: 'text'; text: string } => isObject(c) && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n');
    return { kind: 'result', isError: result.isError === true, text };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    await stop(child, exited);
  }
}

/** Closes the server's input and waits for it to exit; kills it after the grace period. */
async function stop(
  child: ReturnType<typeof spawn>,
  exited: Promise<number | null>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin?.end();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), EXIT_GRACE_MS);
  });
  if ((await Promise.race([exited, late])) === 'late') {
    child.kill('SIGKILL');
    await exited;
  }
  clearTimeout(timer);
}
