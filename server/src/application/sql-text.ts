const IDENT_START = /[A-Za-z_\u0080-\uFFFF]/;
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;
const LINE_END = /[\n\r]/;
const ESCAPE_STRING = /^[eE]'/;
/** What Postgres itself skips. A no-break space is part of a name to it, so it is one here. */
const SPACE = /[ \t\n\r\f\v]/;
const OUTER_SPACE = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;
const ROUTINE_WORDS: readonly string[] = ["function", "procedure"];

export interface Statement {
  readonly text: string;
  /** Its bare words in order, in lower case. Strings, comments and quoted names are left out. */
  readonly words: readonly string[];
}

/** Where a `'...'` string ends; `''` is a quote inside it, and so is `\'` in an `E'...'` string (PostgreSQL 18 docs, 4.1.2.1 and 4.1.2.2). */
function stringEnd(script: string, start: number, hasEscapes: boolean): number {
  let at = start + 1;
  while (at < script.length) {
    const char = script.charAt(at);
    const isPair = (hasEscapes && char === "\\") || script.startsWith("''", at);
    if (!isPair && char === "'") return at + 1;
    at += isPair ? 2 : 1;
  }
  return at;
}

function quotedNameEnd(script: string, start: number): number {
  let at = start + 1;
  while (at < script.length) {
    const isPair = script.startsWith('""', at);
    if (!isPair && script.charAt(at) === '"') return at + 1;
    at += isPair ? 2 : 1;
  }
  return at;
}

function lineCommentEnd(script: string, start: number): number {
  let at = start;
  while (at < script.length && !LINE_END.test(script.charAt(at))) at += 1;
  return at;
}

/** Block comments nest (4.1.5). */
function blockCommentEnd(script: string, start: number): number {
  let depth = 0;
  let at = start;
  while (at < script.length) {
    if (script.startsWith("/*", at)) depth += 1;
    else if (script.startsWith("*/", at)) depth -= 1;
    else {
      at += 1;
      continue;
    }
    at += 2;
    if (depth === 0) return at;
  }
  return at;
}

function dollarQuotedEnd(script: string, start: number): number {
  DOLLAR_TAG.lastIndex = start;
  const tag = DOLLAR_TAG.exec(script)?.[0];
  if (tag === undefined) return start + 1;
  const close = script.indexOf(tag, start + tag.length);
  return close < 0 ? script.length : close + tag.length;
}

function identifierEnd(script: string, start: number): number {
  let at = start;
  while (at < script.length && IDENT_PART.test(script.charAt(at))) at += 1;
  return at;
}

function isCreateRoutine([first, second, third, fourth]: readonly string[]) {
  if (first !== "create") return false;
  const isOrReplace = second === "or" && third === "replace";
  const object = isOrReplace ? fourth : second;
  return object !== undefined && ROUTINE_WORDS.includes(object);
}

/** The statement being read, kept the way psql does (PostgreSQL 18 `src/fe_utils/psqlscan.l`): a `;` ends it outside parentheses and a routine body written in standard SQL. */
class OpenStatement {
  readonly words: string[] = [];
  hasContent = false;
  private parentheses = 0;
  private bodyDepth = 0;

  get isAtTopLevel(): boolean {
    return this.parentheses === 0 && this.bodyDepth === 0;
  }

  word(word: string): void {
    this.words.push(word);
    if (this.parentheses !== 0 || !isCreateRoutine(this.words)) return;
    const opens = word === "begin" || (word === "case" && this.bodyDepth > 0);
    if (opens) this.bodyDepth += 1;
    if (word === "end" && this.bodyDepth > 0) this.bodyDepth -= 1;
  }

  sign(char: string): void {
    if (char === "(") this.parentheses += 1;
    if (char === ")" && this.parentheses > 0) this.parentheses -= 1;
  }
}

function commentEnd(script: string, at: number): number | null {
  if (script.startsWith("--", at)) return lineCommentEnd(script, at);
  if (script.startsWith("/*", at)) return blockCommentEnd(script, at);
  return null;
}

/** The index past the quoted text at `at`, or `null` when none starts there. */
function quotedEnd(script: string, at: number): number | null {
  const char = script.charAt(at);
  if (char === "'") return stringEnd(script, at, false);
  if (char === '"') return quotedNameEnd(script, at);
  if (char === "$") return dollarQuotedEnd(script, at);
  if (ESCAPE_STRING.test(script.slice(at, at + 2))) {
    return stringEnd(script, at + 1, true);
  }
  return null;
}

/** The index past the token at `at`, noted on `open`. */
function tokenEnd(script: string, at: number, open: OpenStatement): number {
  const char = script.charAt(at);
  if (SPACE.test(char)) return at + 1;
  const comment = commentEnd(script, at);
  if (comment !== null) return comment;
  open.hasContent = true;
  const quoted = quotedEnd(script, at);
  if (quoted !== null) return quoted;
  if (IDENT_START.test(char)) {
    const end = identifierEnd(script, at);
    open.word(script.slice(at, end).toLowerCase());
    return end;
  }
  open.sign(char);
  return at + 1;
}

/** Splits a script into its statements, reading strings as `standard_conforming_strings = on`. */
export function statementsOf(script: string): readonly Statement[] {
  const statements: Statement[] = [];
  let open = new OpenStatement();
  let start = 0;
  let at = 0;
  const close = (end: number) => {
    if (!open.hasContent) return;
    statements.push({
      text: script.slice(start, end).replace(OUTER_SPACE, ""),
      words: open.words,
    });
  };
  while (at < script.length) {
    if (script.charAt(at) !== ";" || !open.isAtTopLevel) {
      at = tokenEnd(script, at, open);
      continue;
    }
    close(at);
    open = new OpenStatement();
    at += 1;
    start = at;
  }
  close(script.length);
  return statements;
}
