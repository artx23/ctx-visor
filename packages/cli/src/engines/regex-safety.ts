import { formatErrorMessage } from '../shared/errors.js';

export const DEFAULT_MAX_REGEX_LENGTH = 512;
const MAX_QUANTIFIED_ATOMS = 16;

interface GroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

function skipGroupPrefix(pattern: string, openParenIndex: number): number {
  if (pattern[openParenIndex + 1] !== '?') {
    return openParenIndex;
  }
  const second = pattern[openParenIndex + 2];
  if (second === ':' || second === '=' || second === '!') {
    return openParenIndex + 2;
  }
  if (second === '<') {
    const third = pattern[openParenIndex + 3];
    if (third === '=' || third === '!') {
      return openParenIndex + 3;
    }
    const closeAngle = pattern.indexOf('>', openParenIndex + 3);
    if (closeAngle > openParenIndex + 3) {
      return closeAngle;
    }
  }
  return openParenIndex;
}

// Structural filter for catastrophic backtracking patterns in user-supplied regexes:
// rejects backreferences, nested quantifiers, quantified alternation, and long chains
// of optional/alternating groups (such as `a?^32` or `(a|b)^20`).
export function hasUnsafeBacktracking(pattern: string): boolean {
  const groupStack: GroupState[] = [];
  let currentHasQuantifier: boolean = false;
  let currentHasAlternation: boolean = false;
  let totalQuantifiers = 0;
  let totalAlternationGroups = 0;
  let inCharClass = false;
  let escaped = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;

    if (escaped) {
      escaped = false;
      if (!inCharClass && ch >= '1' && ch <= '9') {
        return true;
      }
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      continue;
    }

    if (ch === '(') {
      groupStack.push({
        hasQuantifier: currentHasQuantifier,
        hasAlternation: currentHasAlternation,
      });
      currentHasQuantifier = false;
      currentHasAlternation = false;
      i = skipGroupPrefix(pattern, i);
      continue;
    }

    if (ch === '|') {
      currentHasAlternation = true;
      continue;
    }

    if (ch === ')') {
      const innerHadQuantifier: boolean = currentHasQuantifier;
      const innerHadAlternation: boolean = currentHasAlternation;
      const outer = groupStack.pop() ?? { hasQuantifier: false, hasAlternation: false };
      if (innerHadAlternation) {
        totalAlternationGroups += 1;
        if (totalAlternationGroups > MAX_QUANTIFIED_ATOMS) {
          return true;
        }
      }

      const nextChar = pattern[i + 1];
      let isRepeatingQuantifier = nextChar === '+' || nextChar === '*';
      let isAnyQuantifier = isRepeatingQuantifier || nextChar === '?';

      if (nextChar === '{') {
        const closeBrace = pattern.indexOf('}', i + 2);
        if (closeBrace > i + 2) {
          const spec = pattern.slice(i + 2, closeBrace);
          if (/^\d+(?:,\d*)?$/.test(spec)) {
            isAnyQuantifier = true;
            const parts = spec.split(',');
            const minCount = Number(parts[0]);
            const maxPart = parts[1];
            if (maxPart === '' || (maxPart !== undefined && Number(maxPart) > 1) || minCount > 1) {
              isRepeatingQuantifier = true;
            }
            i = closeBrace;
          }
        }
      }

      if (isAnyQuantifier) {
        totalQuantifiers += 1;
        if (totalQuantifiers > MAX_QUANTIFIED_ATOMS) {
          return true;
        }
      }

      if (innerHadQuantifier && isAnyQuantifier) {
        return true;
      }

      if (innerHadAlternation && isRepeatingQuantifier) {
        return true;
      }

      currentHasQuantifier = outer.hasQuantifier || innerHadQuantifier || isAnyQuantifier;
      currentHasAlternation = outer.hasAlternation || innerHadAlternation;
      continue;
    }

    if (ch === '+' || ch === '*' || ch === '?') {
      currentHasQuantifier = true;
      totalQuantifiers += 1;
      if (totalQuantifiers > MAX_QUANTIFIED_ATOMS) {
        return true;
      }
      continue;
    }

    if (ch === '{') {
      const closeBrace = pattern.indexOf('}', i + 1);
      if (closeBrace > i + 1 && /^\d+(?:,\d*)?$/.test(pattern.slice(i + 1, closeBrace))) {
        currentHasQuantifier = true;
        totalQuantifiers += 1;
        if (totalQuantifiers > MAX_QUANTIFIED_ATOMS) {
          return true;
        }
        i = closeBrace;
      }
    }
  }

  return false;
}

export interface SafeRegexCompileResult {
  regex?: RegExp;
  error?: string;
}

export function compileSafeUserRegex(
  pattern: string,
  flags: string,
  options: { maxLength?: number; rejectEmptyMatch?: boolean } = {},
): SafeRegexCompileResult {
  const maxLength = options.maxLength ?? DEFAULT_MAX_REGEX_LENGTH;

  if (!pattern || !pattern.trim()) {
    return { error: 'Pattern is empty.' };
  }

  if (pattern.length > maxLength) {
    return { error: `Pattern length (${pattern.length}) exceeds maximum (${maxLength}).` };
  }

  if (hasUnsafeBacktracking(pattern)) {
    return {
      error: 'Pattern contains unsafe backtracking constructs.',
    };
  }

  try {
    const probeFlags = flags.replace(/g/g, '');
    const probe = new RegExp(pattern, probeFlags);
    if (options.rejectEmptyMatch && probe.test('')) {
      return { error: 'Pattern matches empty string.' };
    }
    return { regex: new RegExp(pattern, flags) };
  } catch (error: unknown) {
    return { error: formatErrorMessage(error) };
  }
}
