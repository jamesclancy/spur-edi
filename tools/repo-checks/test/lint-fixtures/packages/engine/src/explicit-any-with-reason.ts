// biome-ignore lint/suspicious/noExplicitAny: third-party callback type is untyped; narrowed by a Zod schema
export const identity = (value: any): unknown => value;
