import { z } from 'zod';

export interface IdMap<V> {
  readonly buckets: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, V>>>>>>;
}

const LEVEL0_COUNT = 64;
const LEVEL1_COUNT = 64;
const ENTRY_PREFIX = '_';

function hashId32(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function bucketKey(id: string): string {
  const hash = hashId32(id);
  const b0 = hash & (LEVEL0_COUNT - 1);
  const b1 = (hash >>> 6) & (LEVEL1_COUNT - 1);
  return `b${String(b0)}/c${String(b1)}`;
}

function splitBucketKeys(id: string): readonly [string, string] {
  const hash = hashId32(id);
  const b0 = hash & (LEVEL0_COUNT - 1);
  const b1 = (hash >>> 6) & (LEVEL1_COUNT - 1);
  return [`b${String(b0)}`, `c${String(b1)}`];
}

function encodeEntryKey(id: string): string {
  return `${ENTRY_PREFIX}${id}`;
}

function decodeEntryKey(entryKey: string): string {
  return entryKey.slice(ENTRY_PREFIX.length);
}

export function defineOwnProp<V>(target: Record<string, V>, key: string, value: V): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

export function readOwnProp<V>(
  obj: Readonly<Record<string, V>>,
  key: string,
): V | undefined {
  if (!Object.hasOwn(obj, key)) {
    return undefined;
  }
  return obj[key];
}

export function cloneOwnDict<V>(
  obj: Readonly<Record<string, V>>,
): Record<string, V> {
  const next: Record<string, V> = {};
  for (const key of Object.keys(obj)) {
    const val = readOwnProp(obj, key);
    if (val !== undefined) {
      defineOwnProp(next, key, val);
    }
  }
  return next;
}

function clonePrefixedDict<V>(obj: Readonly<Record<string, V>>): Record<string, V> {
  // All keys in IdMap buckets start with 'b', 'c', or '_', so '__proto__' never occurs as a key.
  return { ...obj };
}

export function emptyIdMap<V>(): IdMap<V> {
  return { buckets: {} };
}

export function isEmptyIdMap<V>(table: IdMap<V>): boolean {
  return Object.keys(table.buckets).length === 0;
}

export function hasId<V>(table: IdMap<V>, id: string): boolean {
  const [bk0, bk1] = splitBucketKeys(id);
  const l1 = readOwnProp(table.buckets, bk0);
  if (l1 === undefined) {
    return false;
  }
  const leaf = readOwnProp(l1, bk1);
  return leaf !== undefined && Object.hasOwn(leaf, encodeEntryKey(id));
}

export function getById<V>(table: IdMap<V>, id: string): V | undefined {
  const [bk0, bk1] = splitBucketKeys(id);
  const l1 = readOwnProp(table.buckets, bk0);
  if (l1 === undefined) {
    return undefined;
  }
  const leaf = readOwnProp(l1, bk1);
  if (leaf === undefined) {
    return undefined;
  }
  return readOwnProp(leaf, encodeEntryKey(id));
}

export function setById<V>(table: IdMap<V>, id: string, value: V): IdMap<V> {
  return setManyById(table, [[id, value]]);
}

export function setManyById<V>(
  table: IdMap<V>,
  entries: ReadonlyArray<readonly [string, V]>,
): IdMap<V> {
  if (entries.length === 0) {
    return table;
  }
  const nextBuckets: Record<string, Readonly<Record<string, Readonly<Record<string, V>>>>> =
    clonePrefixedDict(table.buckets);
  const mutableL1: Record<string, Record<string, Readonly<Record<string, V>>>> = {};
  const mutableLeaves: Record<string, Record<string, V>> = {};

  for (const [id, value] of entries) {
    const [bk0, bk1] = splitBucketKeys(id);
    let l1 = readOwnProp(mutableL1, bk0);
    if (l1 === undefined) {
      const existingL1 = readOwnProp(nextBuckets, bk0);
      l1 = existingL1 !== undefined ? clonePrefixedDict(existingL1) : {};
      mutableL1[bk0] = l1;
      nextBuckets[bk0] = l1;
    }

    const leafPath = `${bk0}/${bk1}`;
    let leaf = readOwnProp(mutableLeaves, leafPath);
    if (leaf === undefined) {
      const existingLeaf = readOwnProp(l1, bk1);
      leaf = existingLeaf !== undefined ? clonePrefixedDict(existingLeaf) : {};
      mutableLeaves[leafPath] = leaf;
      l1[bk1] = leaf;
    }

    leaf[encodeEntryKey(id)] = value;
  }

  return { buckets: nextBuckets };
}

export function deleteById<V>(table: IdMap<V>, id: string): IdMap<V> {
  const [bk0, bk1] = splitBucketKeys(id);
  const entryKey = encodeEntryKey(id);
  const existingL1 = readOwnProp(table.buckets, bk0);
  if (existingL1 === undefined) {
    return table;
  }
  const existingLeaf = readOwnProp(existingL1, bk1);
  if (existingLeaf === undefined || !Object.hasOwn(existingLeaf, entryKey)) {
    return table;
  }

  const nextBuckets: Record<string, Readonly<Record<string, Readonly<Record<string, V>>>>> =
    clonePrefixedDict(table.buckets);
  const nextL1: Record<string, Readonly<Record<string, V>>> = clonePrefixedDict(existingL1);
  const nextLeaf: Record<string, V> = {};
  let leafCount = 0;
  for (const key of Object.keys(existingLeaf)) {
    if (key === entryKey) {
      continue;
    }
    const val = readOwnProp(existingLeaf, key);
    if (val !== undefined) {
      nextLeaf[key] = val;
      leafCount += 1;
    }
  }
  if (leafCount === 0) {
    delete nextL1[bk1];
  } else {
    nextL1[bk1] = nextLeaf;
  }

  if (Object.keys(nextL1).length === 0) {
    delete nextBuckets[bk0];
  } else {
    nextBuckets[bk0] = nextL1;
  }
  return { buckets: nextBuckets };
}

export function keysOf<V>(table: IdMap<V>): string[] {
  const keys: string[] = [];
  for (const bk0 of Object.keys(table.buckets)) {
    const l1 = readOwnProp(table.buckets, bk0);
    if (l1 === undefined) {
      continue;
    }
    for (const bk1 of Object.keys(l1)) {
      const leaf = readOwnProp(l1, bk1);
      if (leaf === undefined) {
        continue;
      }
      for (const entryKey of Object.keys(leaf)) {
        keys.push(decodeEntryKey(entryKey));
      }
    }
  }
  return keys;
}

export function valuesOf<V>(table: IdMap<V>): V[] {
  const values: V[] = [];
  for (const bk0 of Object.keys(table.buckets)) {
    const l1 = readOwnProp(table.buckets, bk0);
    if (l1 === undefined) {
      continue;
    }
    for (const bk1 of Object.keys(l1)) {
      const leaf = readOwnProp(l1, bk1);
      if (leaf === undefined) {
        continue;
      }
      for (const entryKey of Object.keys(leaf)) {
        const val = readOwnProp(leaf, entryKey);
        if (val !== undefined) {
          values.push(val);
        }
      }
    }
  }
  return values;
}

export function filterIdMap<V>(table: IdMap<V>, predicate: (value: V, id: string) => boolean): IdMap<V> {
  const kept: Array<readonly [string, V]> = [];
  for (const bk0 of Object.keys(table.buckets)) {
    const l1 = readOwnProp(table.buckets, bk0);
    if (l1 === undefined) continue;
    for (const bk1 of Object.keys(l1)) {
      const leaf = readOwnProp(l1, bk1);
      if (leaf === undefined) continue;
      for (const entryKey of Object.keys(leaf)) {
        const val = readOwnProp(leaf, entryKey);
        const id = decodeEntryKey(entryKey);
        if (val !== undefined && predicate(val, id)) {
          kept.push([id, val]);
        }
      }
    }
  }
  return setManyById(emptyIdMap<V>(), kept);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parsePlainDict<V>(
  val: unknown,
  valueSchema: z.ZodType<V>,
  ctx: z.RefinementCtx,
  pathPrefix: string[],
): Record<string, V> | typeof z.NEVER {
  if (!isPlainObject(val)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expected a plain object',
      path: pathPrefix,
    });
    return z.NEVER;
  }
  const out: Record<string, V> = {};
  for (const [key, raw] of Object.entries(val)) {
    const parsed = valueSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          ...issue,
          path: [...pathPrefix, key, ...issue.path],
        });
      }
      return z.NEVER;
    }
    defineOwnProp(out, key, parsed.data);
  }
  return out;
}

export function plainDictSchema<V>(valueSchema: z.ZodType<V>) {
  return z.unknown().transform((val, ctx): Record<string, V> => {
    return parsePlainDict(val, valueSchema, ctx, []);
  });
}

export function idMapSchema<V>(valueSchema: z.ZodType<V>) {
  return z.unknown().transform((val, ctx): IdMap<V> => {
    if (!isPlainObject(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected an IdMap object',
      });
      return z.NEVER;
    }
    const topEntries = Object.entries(val);
    let rawBuckets: unknown;
    let sawBuckets = false;
    for (const [k, v] of topEntries) {
      if (k === 'buckets') {
        rawBuckets = v;
        sawBuckets = true;
      } else {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unexpected key '${k}' in IdMap`,
          path: [k],
        });
        return z.NEVER;
      }
    }
    if (!sawBuckets) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Missing 'buckets' in IdMap",
        path: ['buckets'],
      });
      return z.NEVER;
    }
    if (!isPlainObject(rawBuckets)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected 'buckets' to be a plain object",
        path: ['buckets'],
      });
      return z.NEVER;
    }

    const outBuckets: Record<string, Readonly<Record<string, Readonly<Record<string, V>>>>> = {};
    for (const [bk0, rawL1] of Object.entries(rawBuckets)) {
      if (!isPlainObject(rawL1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Expected level-1 bucket '${bk0}' to be a plain object`,
          path: ['buckets', bk0],
        });
        return z.NEVER;
      }
      const outL1: Record<string, Readonly<Record<string, V>>> = {};
      for (const [bk1, rawLeaf] of Object.entries(rawL1)) {
        const parsedLeaf = parsePlainDict(rawLeaf, valueSchema, ctx, ['buckets', bk0, bk1]);
        if (parsedLeaf === z.NEVER) {
          return z.NEVER;
        }
        for (const entryKey of Object.keys(parsedLeaf)) {
          if (!entryKey.startsWith(ENTRY_PREFIX)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Invalid bucket entry key '${entryKey}'`,
              path: ['buckets', bk0, bk1, entryKey],
            });
            return z.NEVER;
          }
          const id = decodeEntryKey(entryKey);
          const [expBk0, expBk1] = splitBucketKeys(id);
          if (expBk0 !== bk0 || expBk1 !== bk1) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Key '${id}' stored in wrong bucket '${bk0}/${bk1}'`,
              path: ['buckets', bk0, bk1, entryKey],
            });
            return z.NEVER;
          }
        }
        defineOwnProp(outL1, bk1, parsedLeaf);
      }
      defineOwnProp(outBuckets, bk0, outL1);
    }

    return { buckets: outBuckets };
  });
}
