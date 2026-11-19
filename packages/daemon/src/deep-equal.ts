function isPlainRecord(val: unknown): val is object {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Prototype-safe, object-key-order-independent deep equality for JSON-compatible values.
 */
export function deepEqualUnknown(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualUnknown(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }

  const mapA = new Map<string, unknown>(Object.entries(a));
  const mapB = new Map<string, unknown>(Object.entries(b));
  if (mapA.size !== mapB.size) {
    return false;
  }

  for (const [key, valA] of mapA.entries()) {
    if (!mapB.has(key)) {
      return false;
    }
    if (!deepEqualUnknown(valA, mapB.get(key))) {
      return false;
    }
  }

  return true;
}
