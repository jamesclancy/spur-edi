import type { Condition, Update } from '@spur/tracking';

/** A DynamoDB expression with its placeholder maps. */
export interface Expression {
  expression: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
}

/** Collects `#n` and `:v` placeholders while expressions are built. */
export class Placeholders {
  readonly names: Record<string, string> = {};
  readonly values: Record<string, unknown> = {};
  #n = 0;
  #v = 0;

  name(attr: string): string {
    const existing = Object.entries(this.names).find(([, a]) => a === attr);
    if (existing !== undefined) return existing[0];
    const placeholder = `#n${this.#n++}`;
    this.names[placeholder] = attr;
    return placeholder;
  }

  value(v: unknown): string {
    const placeholder = `:v${this.#v++}`;
    this.values[placeholder] = v;
    return placeholder;
  }
}

/** ConditionExpression for a structured condition. */
export function conditionExpression(condition: Condition, p: Placeholders): string {
  if ('and' in condition) {
    return condition.and.map((c) => `(${conditionExpression(c, p)})`).join(' AND ');
  }
  if ('or' in condition) {
    return condition.or.map((c) => `(${conditionExpression(c, p)})`).join(' OR ');
  }
  if ('exists' in condition) return `attribute_exists(${p.name(condition.exists)})`;
  if ('notExists' in condition) return `attribute_not_exists(${p.name(condition.notExists)})`;
  return `${p.name(condition.attr)} ${condition.op} ${p.value(condition.value)}`;
}

/** UpdateExpression for SET, ADD and REMOVE clauses; undefined when there is nothing to do. */
export function updateExpression(changes: Update, p: Placeholders): string | undefined {
  const clauses: string[] = [];
  const set = Object.entries(changes.set ?? {}).filter(([name]) => name !== 'PK' && name !== 'SK');
  if (set.length > 0) {
    clauses.push(`SET ${set.map(([name, v]) => `${p.name(name)} = ${p.value(v)}`).join(', ')}`);
  }
  const add = Object.entries(changes.add ?? {});
  if (add.length > 0) {
    clauses.push(`ADD ${add.map(([name, v]) => `${p.name(name)} ${p.value(v)}`).join(', ')}`);
  }
  const remove = changes.remove ?? [];
  if (remove.length > 0) clauses.push(`REMOVE ${remove.map((name) => p.name(name)).join(', ')}`);
  return clauses.length === 0 ? undefined : clauses.join(' ');
}

/** Spreads names and values into a command input only when they are non-empty. */
export function placeholderInput(p: Placeholders): {
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
} {
  return {
    ...(Object.keys(p.names).length > 0 ? { ExpressionAttributeNames: p.names } : {}),
    ...(Object.keys(p.values).length > 0 ? { ExpressionAttributeValues: p.values } : {}),
  };
}

/** DynamoDB numbers come back as number when exact, as bigint for large integers. */
export function unwrapNumber(text: string): number | bigint {
  if (/^-?\d+$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : BigInt(text);
  }
  return Number(text);
}
