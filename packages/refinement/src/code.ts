/**
 * Behavioral safety for Wave 11 rests on a narrow, checkable guarantee: refinement may only
 * substitute identifiers that the Program IR declares in the current function scope, and insert
 * comments. Everything else must stay byte-identical.
 *
 * Rather than guessing per construct, this module runs ONE linear analysis over the token stream
 * and marks every position that may not be rewritten: member access, struct/union/enum tags and
 * their bodies, macro names, and preprocessor directives (including block comments that span
 * lines inside a directive). Constructs the analyser cannot model are reported as unsupported and
 * the caller must refuse to refine that unit instead of emitting code it cannot prove.
 */

export type TokenKind = 'identifier' | 'number' | 'string' | 'char' | 'comment' | 'preprocessor' | 'punctuation' | 'whitespace';

export interface Token { kind: TokenKind; text: string }

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;
const NUMBER = /^(?:0[xX](?:[0-9A-Fa-f]+(?:\.[0-9A-Fa-f]*)?|\.[0-9A-Fa-f]+)(?:[pP][+-]?[0-9]+)?|0[bB][01]+|(?:[0-9]+\.[0-9]*|\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?)(?:[uUlLfF]|[uU][lL]|[lL][uU])*/;
// Multi-character operators must be single tokens, otherwise `p->x` splits into `-` and `>` and
// member access protection silently stops working.
const OPERATORS = ['->', '++', '--', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '...'];

/** Constructs whose identifier scope this analyser does not model; refinement must refuse them. */
const UNSUPPORTED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /__attribute__|__declspec|_Alignas\s*\(|_Atomic\s*\(/, reason: 'compiler attribute or alignment specifier' },
  { pattern: /\b__(?:builtin_)?offsetof\b|\boffsetof\b/, reason: 'offsetof-style member selector' },
  // Qualifiers may sit between the keyword and `(`: `__asm__ volatile ("nop")`, `asm goto (...)`.
  { pattern: /\b(?:asm|__asm__|__asm)\b[^;{}]{0,60}?(?:\(|\bvolatile\b|\bgoto\b)/, reason: 'inline assembly' },
  { pattern: /#\s*pragma/, reason: '#pragma directive' },
  { pattern: /__block\b|__weak\b|__strong\b|__unsafe_unretained\b/, reason: 'Objective-C ownership qualifier' },
  { pattern: /\b(?:typeof|__typeof__|_Alignof|__alignof__)\b/, reason: 'GNU type or alignment extension' },
  { pattern: /\\\r?\n/, reason: 'line splicing inside the source' },
];

export function unsupportedConstructs(source: string): string[] {
  return UNSUPPORTED_PATTERNS.filter(item => item.pattern.test(source)).map(item => item.reason);
}

/**
 * Scan a preprocessor directive. Comments are replaced before directive parsing in C, so a block
 * comment inside a directive may span newlines without ending it; a backslash-newline also
 * continues the directive. Both must be consumed here or the rest of the line is mislexed.
 */
function scanDirective(source: string, start: number): number {
  let cursor = start + 1;
  while (cursor < source.length) {
    const char = source[cursor]!;
    if (char === '\\' && source[cursor + 1] === '\n') { cursor += 2; continue; }
    if (char === '\\' && source[cursor + 1] === '\r' && source[cursor + 2] === '\n') { cursor += 3; continue; }
    if (char === '/' && source[cursor + 1] === '*') { const end = source.indexOf('*/', cursor + 2); if (end === -1) return source.length; cursor = end + 2; continue; }
    if (char === '/' && source[cursor + 1] === '/') { const end = source.indexOf('\n', cursor + 2); return end === -1 ? source.length : end; }
    if (char === '\n') return cursor;
    cursor += 1;
  }
  return source.length;
}

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let atLineStart = true;

  const push = (kind: TokenKind, text: string) => {
    tokens.push({ kind, text });
    index += text.length;
    // Comments do not end a logical line: `/* note */ #define X` is still a directive.
    if (kind === 'whitespace') { if (text.includes('\n')) atLineStart = true; }
    else if (kind !== 'comment') atLineStart = false;
  };

  while (index < source.length) {
    const char = source[index]!;
    // A preprocessor directive owns the whole logical line and is never rewritten. Leading
    // whitespace (and comments) before `#` are allowed, so the check must not require column zero.
    if (char === '#' && atLineStart) { const end = scanDirective(source, index); push('preprocessor', source.slice(index, end)); continue; }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index); const stop = end === -1 ? source.length : end;
      push('comment', source.slice(index, stop)); continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2); const stop = end === -1 ? source.length : end + 2;
      push('comment', source.slice(index, stop)); continue;
    }
    if (char === '"' || char === '\'') {
      const quote = char; let cursor = index + 1;
      while (cursor < source.length) { if (source[cursor] === '\\') { cursor += 2; continue; } if (source[cursor] === quote) { cursor += 1; break; } cursor += 1; }
      push(quote === '"' ? 'string' : 'char', source.slice(index, cursor)); continue;
    }
    if (IDENT_START.test(char)) {
      let cursor = index + 1; while (cursor < source.length && IDENT_PART.test(source[cursor]!)) cursor += 1;
      push('identifier', source.slice(index, cursor)); continue;
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const match = NUMBER.exec(source.slice(index));
      if (match && match[0].length) { push('number', match[0]); continue; }
      push('number', char); continue;
    }
    if (/\s/.test(char)) {
      let cursor = index + 1; while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
      push('whitespace', source.slice(index, cursor)); continue;
    }
    const operator = OPERATORS.find(candidate => source.startsWith(candidate, index));
    if (operator) { push('punctuation', operator); continue; }
    push('punctuation', char);
  }
  return tokens;
}

export interface TokenAnalysis {
  /** Macro names declared or tested by preprocessor directives. */
  macros: Set<string>;
  /** Positions that must never be rewritten. */
  protectedPositions: Set<number>;
  /** Positions of preprocessor tokens (whole directive lines). */
  directives: Set<number>;
}

/**
 * One linear pass over the token stream. A compound body starts only when `{` directly follows
 * `struct`/`union`/`enum` or its tag; a `struct X *` in a signature therefore never turns the
 * function body into a compound body. Member access, tags, compound bodies and macro names are
 * marked as protected.
 */
export function analyzeTokens(tokens: Token[]): TokenAnalysis {
  const significant: number[] = [];
  for (let position = 0; position < tokens.length; position += 1) {
    const token = tokens[position]!;
    if (token.kind !== 'whitespace' && token.kind !== 'comment') significant.push(position);
  }

  const macros = new Set<string>();
  const protectedPositions = new Set<number>();
  const directives = new Set<number>();
  const compoundKeywords = new Set(['struct', 'union', 'enum']);
  const compoundStack: boolean[] = [];

  for (let cursor = 0; cursor < significant.length; cursor += 1) {
    const position = significant[cursor]!;
    const token = tokens[position]!;
    const previousPosition = cursor > 0 ? significant[cursor - 1]! : undefined;
    const previous = previousPosition === undefined ? undefined : tokens[previousPosition]!;

    if (token.kind === 'preprocessor') {
      // The whole directive is one token: nothing inside it may be rewritten.
      directives.add(position);
      const body = token.text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
      const declared = /^[#\s]*(?:define|undef|ifdef|ifndef)\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(body);
      if (declared) macros.add(declared[1]!);
      for (const match of body.matchAll(/\bdefined\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)/g)) macros.add(match[1]!);
      continue;
    }

    if (token.kind === 'identifier') {
      // `struct X` / `union X` / `enum X`: the tag is protected, and a following `{` opens a body.
      if (previous && previous.kind === 'identifier' && compoundKeywords.has(previous.text)) { protectedPositions.add(position); continue; }
      if (previous && previous.kind === 'punctuation' && (previous.text === '.' || previous.text === '->')) { protectedPositions.add(position); continue; }
      if (compoundStack.length && compoundStack[compoundStack.length - 1]) { protectedPositions.add(position); continue; }
      if (macros.has(token.text)) { protectedPositions.add(position); continue; }
      continue;
    }

    if (token.kind !== 'punctuation') continue;
    if (token.text === '{') {
      // A compound body is `struct {`, `struct tag {`, `union tag {`, `enum tag {` — nothing else.
      const isCompound = Boolean(previous && previous.kind === 'identifier' && compoundKeywords.has(previous.text))
        || Boolean(previous && previous.kind === 'identifier' && previousPosition !== undefined && (() => {
          const before = previousSignificantPosition(tokens, previousPosition);
          return before !== undefined && tokens[before]!.kind === 'identifier' && compoundKeywords.has(tokens[before]!.text);
        })());
      compoundStack.push(isCompound);
    } else if (token.text === '}') { compoundStack.pop(); }
  }

  return { macros, protectedPositions, directives };
}

function previousSignificantPosition(tokens: Token[], position: number): number | undefined {
  for (let cursor = position - 1; cursor >= 0; cursor -= 1) {
    const token = tokens[cursor]!;
    if (token.kind === 'whitespace' || token.kind === 'comment') continue;
    return cursor;
  }
  return undefined;
}

export interface RenameOutcome { text: string; applied: Map<string, number>; skipped: Array<{ identifier: string; reason: string }> }

/**
 * Rename only freestanding identifiers. Anything the analysis marked as protected is preserved and
 * reported, so a caller can review exactly what was left alone and why.
 */
export function renameIdentifiers(source: string, renames: Map<string, string>): RenameOutcome {
  const tokens = tokenize(source);
  const analysis = analyzeTokens(tokens);
  const applied = new Map<string, number>();
  const skipped = new Map<string, string>();
  const text = tokens.map((token, position) => {
    if (token.kind !== 'identifier' || !renames.has(token.text)) return token.text;
    if (analysis.protectedPositions.has(position)) {
      skipped.set(token.text, analysis.macros.has(token.text) ? 'identifier is a macro name' : 'identifier is a member, tag, field or directive name');
      return token.text;
    }
    applied.set(token.text, (applied.get(token.text) ?? 0) + 1);
    return renames.get(token.text)!;
  }).join('');
  for (const name of renames.keys()) if (!applied.has(name) && !skipped.has(name)) skipped.set(name, 'identifier does not appear as a free identifier');
  return { text, applied, skipped: [...skipped].map(([identifier, reason]) => ({ identifier, reason })) };
}

export interface StructureIssue { position: number; reason: string }

/**
 * Prove that the refined text differs from the original only by the approved identifier
 * substitutions and by comments. Checks both soundness (nothing protected was touched, nothing
 * unapproved changed) and completeness (every free occurrence of an approved rename was applied),
 * so a partially renamed body can never be reported as successful.
 */
export function compareStructure(before: string, after: string, allowed: Map<string, string>): StructureIssue[] {
  const strip = (source: string) => tokenize(source).filter(token => token.kind !== 'whitespace' && token.kind !== 'comment');
  const left = strip(before); const right = strip(after);
  const analysis = analyzeTokens(left);
  const issues: StructureIssue[] = [];
  if (left.length !== right.length) return [{ position: Math.min(left.length, right.length), reason: `token count changed from ${left.length} to ${right.length}` }];

  // Count free occurrences of each approved name; a rename must cover all of them.
  const freeOccurrences = new Map<string, number>();
  left.forEach((token, position) => {
    if (token.kind === 'identifier' && allowed.has(token.text) && !analysis.protectedPositions.has(position)) freeOccurrences.set(token.text, (freeOccurrences.get(token.text) ?? 0) + 1);
  });
  const appliedOccurrences = new Map<string, number>();
  right.forEach(token => { if (token.kind === 'identifier') for (const [from, to] of allowed) if (token.text === to) appliedOccurrences.set(from, (appliedOccurrences.get(from) ?? 0) + 1); });
  for (const [from, expected] of freeOccurrences) {
    const actual = appliedOccurrences.get(from) ?? 0;
    if (actual !== expected) issues.push({ position: 0, reason: `identifier ${from} was renamed ${actual} of ${expected} occurrences` });
  }

  for (let position = 0; position < left.length; position += 1) {
    const a = left[position]!; const b = right[position]!;
    if (a.kind !== b.kind) { issues.push({ position, reason: `token kind changed from ${a.kind} to ${b.kind}` }); continue; }
    if (a.kind === 'identifier' && a.text !== b.text) {
      if (analysis.protectedPositions.has(position)) { issues.push({ position, reason: `protected identifier ${a.text} was rewritten` }); continue; }
      if (allowed.get(a.text) !== b.text) issues.push({ position, reason: `identifier ${a.text} changed to ${b.text} without an approved rename` });
    } else if (a.kind !== 'identifier' && a.text !== b.text) {
      issues.push({ position, reason: `${a.kind} token changed from ${JSON.stringify(a.text.slice(0, 40))} to ${JSON.stringify(b.text.slice(0, 40))}` });
    }
  }
  return issues;
}

/** Comment text must never terminate its own delimiter, open a nested one, or smuggle in code. */
export function commentSafe(value: string, limit = 200): string {
  return value.replace(/\*\//g, '* /').replace(/\/\*/g, '/ *').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** Insert a header comment block without touching the code body. */
export function prependComment(source: string, comment: string): string {
  const trimmed = comment.trim();
  if (!trimmed) return source;
  if (!trimmed.startsWith('/*') || !trimmed.endsWith('*/')) throw new Error('REFINEMENT_SAFETY: comment block must be delimited by /* and */');
  const interior = trimmed.slice(2, -2);
  // Any `*​/` inside the interior would close the comment early and let text escape as code.
  if (interior.includes('*/') || interior.includes('/*')) throw new Error('REFINEMENT_SAFETY: comment block contains an unbalanced delimiter');
  return `${trimmed}\n${source}`;
}

/** Identifiers that may be substituted: free of member access, tags, fields and macro names. */
export function freeIdentifiers(source: string): Set<string> {
  const tokens = tokenize(source);
  const analysis = analyzeTokens(tokens);
  const names = new Set<string>();
  tokens.forEach((token, position) => { if (token.kind === 'identifier' && !analysis.protectedPositions.has(position)) names.add(token.text); });
  return names;
}

/** Names that a rename must not collide with: macro names, tags and compound-body member names. */
export function reservedCIdentifiers(source: string): Set<string> {
  const tokens = tokenize(source);
  const analysis = analyzeTokens(tokens);
  const names = new Set<string>(analysis.macros);
  tokens.forEach((token, position) => { if (token.kind === 'identifier' && analysis.protectedPositions.has(position)) names.add(token.text); });
  return names;
}

/** Backwards-compatible helper: structural comparison only, no rename allowance. */
export function codeSkeleton(source: string): string {
  return tokenize(source).filter(token => token.kind !== 'whitespace' && token.kind !== 'comment')
    .map(token => token.kind === 'identifier' ? 'ID' : token.kind === 'number' ? 'NUM' : token.kind === 'string' ? 'STR' : token.kind === 'char' ? 'CHR' : token.kind === 'preprocessor' ? 'PRE' : token.text)
    .join('');
}

export function identifiersIn(source: string): string[] {
  return [...freeIdentifiers(source)];
}
