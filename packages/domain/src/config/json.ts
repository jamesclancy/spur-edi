import { z } from 'zod';

/** Any JSON object (string keys, JSON values). */
export const jsonObjectSchema = z.record(z.string(), z.json());
export type JsonObject = z.infer<typeof jsonObjectSchema>;
