/**
 * Minimal linear-time shell word scanning for the secret redactor.
 *
 * Input is arbitrary text (commands, logs, source code, JSON fragments), so quotes are tracked per
 * physical line only, and backslash-escaped quotes are a separate style because commands are often
 * embedded in JSON or `bash -c "..."` strings.
 */
export type QuoteToken = '"' | "'" | '`' | '\\"' | "\\'";

export interface ShellValue {
  /** Value without surrounding quotes and without trailing separators. */
  text: string;
  openQuote: QuoteToken | '';
  closeQuote: QuoteToken | '';
  /** Index just past the value (and its closing quote). */
  end: number;
  /** Separators or brackets that directly follow an unquoted value, such as `;` or `),`. */
  trailing: string;
}

/**
 * How a value ends:
 * - `shell`: at whitespace or a shell operator, so that the next command stays visible.
 * - `code`: like `shell`, but a quoted string also ends before punctuation, as in `"x"+y`.
 * - `line`: only at whitespace. Operators are part of a value in config files.
 */
export type ValueSyntax = 'shell' | 'code' | 'line';

const LETTER_REGEX = /[A-Za-z]/;
const STRING_LITERAL_PREFIX_REGEX = /(?:^|[^A-Za-z0-9_])[bfru]{1,2}$/i;
// What can follow a quote that closes a string, as opposed to one that opens a value.
const AFTER_CLOSED_STRING_REGEX = /[\s+,;:.)\]}<>&|?]/;
const SHELL_OPERATOR_REGEX = /[;&|<>]/;
const ENV_FLAG_REGEX = /(?:^|\s)(?:-e|--env|--build-arg)$/;
const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
];

function quoteTokenAt(input: string, index: number): QuoteToken | undefined {
  const ch = input[index];
  if (ch === '"' || ch === "'" || ch === '`') {
    return ch;
  }
  if (ch === '\\') {
    const next = input[index + 1];
    return next === '"' ? '\\"' : next === "'" ? "\\'" : undefined;
  }
  return undefined;
}

function isApostrophe(input: string, index: number): boolean {
  return (
    LETTER_REGEX.test(input[index - 1] ?? '') &&
    LETTER_REGEX.test(input[index + 1] ?? '') &&
    !STRING_LITERAL_PREFIX_REGEX.test(input.slice(Math.max(0, index - 3), index))
  );
}

function isLiteralNewlineAt(input: string, index: number): boolean {
  return input.startsWith('\\n', index) || input.startsWith('\\r\\n', index);
}

/** Tracks which quotes are open at increasing positions, visiting every character at most once. */
export class OpenQuoteTracker {
  private readonly input: string;
  private readonly open = new Set<QuoteToken>();
  private position = 0;
  private nextNewline: number;

  public constructor(input: string) {
    this.input = input;
    this.nextNewline = input.indexOf('\n');
  }

  /** `index` must not decrease between calls. */
  public openAt(index: number): ReadonlySet<QuoteToken> {
    while (this.nextNewline >= 0 && this.nextNewline < index) {
      this.position = this.nextNewline + 1;
      this.open.clear();
      this.nextNewline = this.input.indexOf('\n', this.position);
    }
    while (this.position < index) {
      const quote = quoteTokenAt(this.input, this.position);
      if (quote) {
        if (quote !== "'" || !isApostrophe(this.input, this.position)) {
          this.toggle(quote);
        }
        this.position += quote.length;
      } else {
        this.position += this.input[this.position] === '\\' ? 2 : 1;
      }
    }
    return this.open;
  }

  /** Closing a quote also closes the ones opened inside it, as in `"'"`. */
  private toggle(quote: QuoteToken): void {
    if (!this.open.has(quote)) {
      this.open.add(quote);
      return;
    }
    let isInside = false;
    for (const token of this.open) {
      isInside ||= token === quote;
      if (isInside) {
        this.open.delete(token);
      }
    }
  }
}

/** Outside a string, `\"` is an escaped character rather than a delimiter. */
function isEscapedOutsideString(quote: QuoteToken, enclosing: ReadonlySet<QuoteToken>): boolean {
  return (quote === '\\"' && !enclosing.has('"')) || (quote === "\\'" && !enclosing.has("'"));
}

interface QuotedPart {
  /** The closing quote, or where the line or the enclosing quoted string ends without one. */
  index: number;
  closed: boolean;
  /** Where the literal text stops, because a shell would run what follows. */
  literalEnd: number;
}

function findQuoteEnd(
  input: string,
  from: number,
  quote: QuoteToken,
  enclosing: ReadonlySet<QuoteToken>,
): QuotedPart {
  const expands = quote === '"' || quote === '\\"';
  let substitution = -1;
  let operator = -1;
  const finish = (index: number, closed: boolean): QuotedPart => {
    // An unclosed or escaped quote may be a misread one, so its operators count as real.
    const isReliable = closed && !isEscapedOutsideString(quote, enclosing);
    const stops = [substitution, isReliable ? -1 : operator, index].filter((stop) => stop >= 0);
    let literalEnd = Math.min(...stops);
    while (literalEnd < index && literalEnd > from && /[ \t]/.test(input[literalEnd - 1]!)) {
      literalEnd -= 1;
    }
    return { index, closed, literalEnd };
  };

  let i = from;
  while (i < input.length && input[i] !== '\n') {
    const token = quoteTokenAt(input, i);
    if (token === quote) {
      return finish(i, true);
    }
    if (token && enclosing.has(token)) {
      break;
    }
    if (quote === "'" && token === "\\'") {
      // Backslash is not an escape character inside single quotes.
      return finish(i + 1, true);
    }
    if (expands && substitution < 0 && (token === '`' || input.startsWith('$(', i))) {
      substitution = i;
    }
    if (operator < 0 && SHELL_OPERATOR_REGEX.test(input[i]!)) {
      operator = i;
    }
    i += token ? token.length : input[i] === '\\' && quote !== "'" ? 2 : 1;
  }
  const index = Math.min(i, input.length);
  return finish(index > from && input[index - 1] === '\r' ? index - 1 : index, false);
}

/**
 * Finds the next whitespace, literal `\n`, or enclosing quote that ends the word. `quotedEnd` is the
 * index just past the last closed quoted part, which always belongs to the value.
 */
function findWordEnd(
  input: string,
  from: number,
  enclosing: ReadonlySet<QuoteToken>,
  syntax: ValueSyntax,
): { index: number; quotedEnd: number } {
  const stopsAtOperators = syntax !== 'line';
  let i = from;
  let quotedEnd = from;
  let depth = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      break;
    }
    const quote = quoteTokenAt(input, i);
    if (quote) {
      if (enclosing.has(quote) || (quote === '`' && stopsAtOperators)) {
        break;
      }
      i += quote.length;
      if (quote !== '`' && !(stopsAtOperators && isEscapedOutsideString(quote, enclosing))) {
        const part = findQuoteEnd(input, i, quote, enclosing);
        if (part.closed && stopsAtOperators && part.literalEnd < part.index) {
          i = part.literalEnd;
          break;
        }
        if (part.closed) {
          i = part.index + quote.length;
          quotedEnd = i;
        }
      }
      continue;
    }
    if (ch === '\\') {
      // The second check is a line continuation.
      if (isLiteralNewlineAt(input, i) || /^\r?\n/.test(input.slice(i + 1, i + 3))) {
        break;
      }
      i += 2;
      continue;
    }
    if (stopsAtOperators) {
      if (SHELL_OPERATOR_REGEX.test(ch) || (ch === ')' && depth === 0) || input.startsWith('$(', i)) {
        break;
      }
      depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
    }
    i += 1;
  }
  return { index: Math.min(i, input.length), quotedEnd };
}

function trimTrailingSeparators(word: string, minLength: number): string {
  const trimmable = new Set([';', ',', ':', '.', '|', '&', '"', "'", '`']);
  for (const [opener, closer] of BRACKET_PAIRS) {
    if (!word.includes(opener)) {
      trimmable.add(closer);
    }
  }
  let end = word.length;
  while (end > minLength && trimmable.has(word[end - 1]!)) {
    end -= 1;
  }
  return word.slice(0, end);
}

function readWord(
  input: string,
  start: number,
  enclosing: ReadonlySet<QuoteToken>,
  syntax: ValueSyntax,
): ShellValue {
  const { index: wordEnd, quotedEnd } = findWordEnd(input, start, enclosing, syntax);
  const word = input.slice(start, wordEnd);
  const text = trimTrailingSeparators(word, quotedEnd - start);
  const next = input[wordEnd] ?? '';
  return {
    text,
    openQuote: '',
    closeQuote: '',
    end: start + text.length,
    trailing: word.slice(text.length) + (next === ')' || SHELL_OPERATOR_REGEX.test(next) ? next : ''),
  };
}

/**
 * Reads the value that starts at `start`: up to the next unquoted whitespace, with quoted parts
 * handled whole; `syntax` says what else ends it. Returns `undefined` when `start` is the end of a string literal
 * (`"token=" + token`), so there is no value to read.
 */
export function readShellValue(
  input: string,
  start: number,
  openQuotes: ReadonlySet<QuoteToken>,
  syntax: ValueSyntax,
): ShellValue | undefined {
  let enclosing = openQuotes;
  const quote = quoteTokenAt(input, start);

  if (quote) {
    const contentStart = start + quote.length;
    if (openQuotes.has(quote)) {
      const next = input[contentStart];
      if (next === undefined || /[/\\]/.test(next) || AFTER_CLOSED_STRING_REGEX.test(next)) {
        return undefined;
      }
      // Unbalanced quotes earlier on the line: trust the character after the quote instead.
      const remaining = new Set(openQuotes);
      remaining.delete(quote);
      enclosing = remaining;
    }

    const { index, closed, literalEnd } = findQuoteEnd(input, contentStart, quote, enclosing);
    if (!closed || (syntax !== 'line' && literalEnd < index)) {
      const end = syntax === 'line' ? index : literalEnd;
      const text = input.slice(contentStart, end);
      return { text, openQuote: quote, closeQuote: '', end, trailing: '' };
    }

    const end = index + quote.length;
    const next = input[end];
    const nextQuote = quoteTokenAt(input, end);
    let endsValue: boolean;
    if (syntax === 'shell') {
      endsValue = readWord(input, start, enclosing, syntax).end === end;
    } else if (nextQuote) {
      endsValue = enclosing.has(nextQuote);
    } else {
      endsValue =
        next === undefined ||
        AFTER_CLOSED_STRING_REGEX.test(next) ||
        input.startsWith('/>', end) ||
        isLiteralNewlineAt(input, end);
    }
    if (endsValue) {
      const text = input.slice(contentStart, index);
      return { text, openQuote: quote, closeQuote: quote, end, trailing: '' };
    }
  }

  return readWord(input, start, enclosing, syntax);
}

/**
 * Reads the rest of a quoted argument, as in `["--password=correct horse"]` or
 * `-e "KEY=correct horse"`, where the assignment starts right after the opening quote and
 * whitespace does not end the value.
 */
export function readQuotedArgumentValue(
  input: string,
  argumentStart: number,
  valueStart: number,
): ShellValue | undefined {
  const quote =
    quoteTokenAt(input, argumentStart - 2)?.length === 2
      ? quoteTokenAt(input, argumentStart - 2)
      : quoteTokenAt(input, argumentStart - 1);
  if (!quote || quote === '`') {
    return undefined;
  }
  let before = argumentStart - quote.length;
  while (before > 0 && /\s/.test(input[before - 1]!)) {
    before -= 1;
  }
  const isListItem = input[before - 1] === '[' || input[before - 1] === ',';
  if (!isListItem && !ENV_FLAG_REGEX.test(input.slice(Math.max(0, before - 12), before))) {
    return undefined;
  }
  const { index, closed } = findQuoteEnd(input, valueStart, quote, new Set());
  if (!closed) {
    return undefined;
  }
  // `KEY=value` can also start a command (`["sh", "-c", "KEY=x && run"]`, `perl -e "..."`), whose
  // later statements must stay visible. An argument that starts with a flag is a single value.
  const argument = input.slice(valueStart, index);
  const statementEnd = input[argumentStart] === '-' ? -1 : argument.search(/[;&|<>`]|\$\(/);
  const text = statementEnd >= 0 ? argument.slice(0, statementEnd).trimEnd() : argument;
  return { text, openQuote: '', closeQuote: '', end: valueStart + text.length, trailing: '' };
}

/**
 * Extends an unquoted value over the following words, for formats where a value runs to the end of
 * the line. Stops at a ` #` comment or an enclosing quote.
 */
export function extendValueToLineEnd(
  input: string,
  value: ShellValue,
  openQuotes: ReadonlySet<QuoteToken>,
): ShellValue {
  let end = value.end;
  let i = value.end;
  while (i < input.length && input[i] !== '\n' && !isLiteralNewlineAt(input, i)) {
    const quote = quoteTokenAt(input, i);
    if (quote && openQuotes.has(quote)) {
      break;
    }
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    // The first word after the value decides: an operator or separator means that this is code.
    if (ch === '#' ? i > end : end === value.end && !/[A-Za-z0-9]/.test(ch)) {
      break;
    }
    i += quote?.length ?? 1;
    end = i;
  }
  return end === value.end ? value : { ...value, end, trailing: '' };
}
