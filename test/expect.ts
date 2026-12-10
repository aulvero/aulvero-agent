// A small expect() on top of node:assert, so tests run with Node's own runner (no native deps).
import assert from "node:assert/strict";

export function expect(actual: any) {
  return {
    toBe: (v: unknown) => assert.equal(actual, v),
    toEqual: (v: unknown) => assert.deepEqual(actual, v),
    toContain: (v: unknown) => assert.ok(actual.includes(v), `${JSON.stringify(actual)} should contain ${JSON.stringify(v)}`),
    toMatch: (re: RegExp) => assert.match(String(actual), re),
    toThrow: (re?: RegExp) => assert.throws(actual, re),
    toBeGreaterThan: (n: number) => assert.ok(actual > n, `${actual} > ${n}`),
    toBeLessThan: (n: number) => assert.ok(actual < n, `${actual} < ${n}`),
    toMatchObject: (o: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(o)) assert.deepEqual(actual[k], v, k);
    },
  };
}
