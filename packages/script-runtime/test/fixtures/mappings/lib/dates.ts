import { pad } from './pad';

export function toIsoDate(ccyymmdd: string): string {
  return `${ccyymmdd.slice(0, 4)}-${pad(ccyymmdd.slice(4, 6))}-${pad(ccyymmdd.slice(6, 8))}`;
}
