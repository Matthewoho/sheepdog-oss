import type { ParsedCommandOptions, ParsedFlagOccurrence, ShellWord } from './types.js';

export interface OptionParseConfig {
  readonly valueTakingShortFlags?: readonly string[];
  readonly valueTakingLongFlags?: readonly string[];
}

export function parseCommandOptions(
  args: readonly ShellWord[],
  config?: OptionParseConfig,
): ParsedCommandOptions {
  const valueShort = new Set(config?.valueTakingShortFlags ?? []);
  const valueLong = new Set(config?.valueTakingLongFlags ?? []);

  const flags: ParsedFlagOccurrence[] = [];
  const positionals: ShellWord[] = [];
  let afterDoubleDash = false;

  let i = 0;
  while (i < args.length) {
    const cur = args[i];
    if (cur === undefined) {
      break;
    }

    if (afterDoubleDash) {
      positionals.push(cur);
      i += 1;
      continue;
    }

    if (cur.value === '--') {
      afterDoubleDash = true;
      i += 1;
      continue;
    }

    if (cur.value.startsWith('--') && cur.value.length > 2) {
      const eqIdx = cur.value.indexOf('=');
      if (eqIdx > 2) {
        const name = cur.value.slice(0, eqIdx);
        const val = cur.value.slice(eqIdx + 1);
        flags.push({
          name,
          value: val,
          hasDynamicValue: cur.hasDynamic,
          raw: cur.raw,
        });
        i += 1;
        continue;
      }

      const name = cur.value;
      const takesValue =
        valueLong.has(name) ||
        Array.from(valueLong).some((vl) => vl.startsWith(name) && name.length >= 4);
      if (takesValue && i + 1 < args.length) {
        const nextWord = args[i + 1];
        if (nextWord !== undefined) {
          flags.push({
            name,
            value: nextWord.value,
            hasDynamicValue: nextWord.hasDynamic,
            raw: `${cur.raw} ${nextWord.raw}`,
          });
          i += 2;
          continue;
        }
      }

      flags.push({
        name,
        value: undefined,
        hasDynamicValue: false,
        raw: cur.raw,
      });
      i += 1;
      continue;
    }

    if (cur.value.startsWith('-') && cur.value.length > 1) {
      const body = cur.value.slice(1);
      // Expand merged short options respecting valueTakingShortFlags
      for (let k = 0; k < body.length; k += 1) {
        const ch = body[k];
        if (ch === undefined) break;
        const shortFlag = `-${ch}`;
        if (valueShort.has(shortFlag)) {
          const rest = body.slice(k + 1);
          if (rest.length > 0) {
            flags.push({
              name: shortFlag,
              value: rest,
              hasDynamicValue: cur.hasDynamic,
              raw: cur.raw,
            });
          } else if (i + 1 < args.length) {
            const nextWord = args[i + 1];
            if (nextWord !== undefined) {
              flags.push({
                name: shortFlag,
                value: nextWord.value,
                hasDynamicValue: nextWord.hasDynamic,
                raw: `${cur.raw} ${nextWord.raw}`,
              });
              i += 1;
            }
          } else {
            flags.push({
              name: shortFlag,
              value: undefined,
              hasDynamicValue: false,
              raw: cur.raw,
            });
          }
          break;
        }
        flags.push({
          name: shortFlag,
          value: undefined,
          hasDynamicValue: false,
          raw: shortFlag,
        });
      }
      i += 1;
      continue;
    }

    positionals.push(cur);
    i += 1;
  }

  return { flags, positionals, afterDoubleDash };
}

/**
 * Matches a parsed flag name against a rule flag.
 * Supports GNU unambiguous long-option prefix abbreviations (e.g., `--forc` matches `--force`),
 * while refusing to match a longer different flag (e.g., `--force-with-lease` does NOT match `--force`).
 */
export function matchFlagName(
  actualFlag: string,
  ruleFlag: string,
  minPrefixLen = 4,
): boolean {
  if (actualFlag === ruleFlag) {
    return true;
  }
  if (
    actualFlag.startsWith('--') &&
    ruleFlag.startsWith('--') &&
    actualFlag.length >= minPrefixLen &&
    actualFlag.length < ruleFlag.length &&
    ruleFlag.startsWith(actualFlag)
  ) {
    return true;
  }
  return false;
}
