// Exact arithmetic, so the model never does maths in its head.
// A small recursive-descent parser: numbers, + - * / // % ^, parentheses and maths functions.
// Nothing is ever evaluated as code.

import { failed, result, type ToolResult } from "./types.js";

export class CalcError extends Error {}

const FUNCS: Record<string, (...args: number[]) => number> = {
  sqrt: Math.sqrt, racine: Math.sqrt, cbrt: Math.cbrt,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  log: Math.log10, log10: Math.log10, log2: Math.log2, ln: Math.log, exp: Math.exp,
  abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
  factorial: factorial, fact: factorial,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };

function factorial(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > 170) throw new CalcError("factorial needs a whole number from 0 to 170");
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

/** Everyday notation to plain syntax: ×, ÷, ^, 1,000,000, 1 000 000, 3,5 (French decimal), 20 %. */
export function normalize(expr: string): string {
  let s = expr.trim().replace(/[=?]+\s*$/, "").trim();
  s = s.replace(/[×·✕]/g, "*").replace(/÷/g, "/").replace(/[−–]/g, "-").replace(/√/g, "sqrt").replace(/π/g, "pi");
  s = s.replace(/(\d)[   ](?=\d{3}\b)/g, "$1");                       // 1 000 000
  s = s.replace(/\b\d{1,3}(?:,\d{3})+(?![\d,])/g, (m) => m.replace(/,/g, ""));   // 1,000,000
  s = s.replace(/(\d),(\d)/g, "$1.$2");                                          // 3,5
  s = s.replace(/(\d+(?:\.\d+)?)\s*%/g, "($1/100)");                             // 20%
  s = s.replace(/(\d)\s*[xX]\s*(?=\d)/g, "$1*");                                 // 3 x 4
  s = s.replace(/(\d)\s*\(/g, "$1*(").replace(/\)\s*\(/g, ")*(");                // 2(3+4)
  return s;
}

type Token = { type: "num"; value: number } | { type: "id"; value: string } | { type: "op"; value: string };

function tokenize(s: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/.exec(s.slice(i));
    if (num) { tokens.push({ type: "num", value: Number(num[1]) }); i += num[1].length; continue; }
    const id = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(s.slice(i));
    if (id) { tokens.push({ type: "id", value: id[0].toLowerCase() }); i += id[0].length; continue; }
    const op = /^(\*\*|\/\/|[-+*/%^(),])/.exec(s.slice(i));
    if (op) { tokens.push({ type: "op", value: op[1] === "^" ? "**" : op[1] }); i += op[1].length; continue; }
    throw new CalcError(`unexpected "${c}"`);
  }
  return tokens;
}

/** Grammar: expr = term (("+"|"-") term)* ; term = unary (("*"|"/"|"//"|"%") unary)* ;
 *  unary = ("+"|"-") unary | power ; power = atom ("**" unary)? ; atom = num | const | func "(" args ")" | "(" expr ")" */
function parse(tokens: Token[]): number {
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => peek()?.type === "op" && peek()!.value === v;
  const eat = (v: string) => {
    if (!isOp(v)) throw new CalcError(`expected "${v}"`);
    pos++;
  };
  const expr = (): number => {
    let v = term();
    while (isOp("+") || isOp("-")) {
      const op = tokens[pos++].value;
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const term = (): number => {
    let v = unary();
    while (isOp("*") || isOp("/") || isOp("//") || isOp("%")) {
      const op = tokens[pos++].value;
      const r = unary();
      if (op !== "*" && r === 0) throw new CalcError("division by zero");
      v = op === "*" ? v * r : op === "/" ? v / r : op === "//" ? Math.floor(v / r) : ((v % r) + r) % r;
    }
    return v;
  };
  const unary = (): number => {
    if (isOp("-")) { pos++; return -unary(); }
    if (isOp("+")) { pos++; return unary(); }
    return power();
  };
  const power = (): number => {
    const base = atom();
    if (isOp("**")) {
      pos++;
      const exp = unary();
      if (Math.abs(exp) > 1000) throw new CalcError("number too large");
      return base ** exp;
    }
    return base;
  };
  const atom = (): number => {
    const t = peek();
    if (!t) throw new CalcError("incomplete expression");
    if (t.type === "num") { pos++; return t.value; }
    if (t.type === "id") {
      pos++;
      if (t.value in CONSTS && !isOp("(")) return CONSTS[t.value];
      const fn = FUNCS[t.value];
      if (!fn) throw new CalcError(`unknown name "${t.value}"`);
      eat("(");
      const args = [expr()];
      while (isOp(",")) { pos++; args.push(expr()); }
      eat(")");
      return fn(...args);
    }
    if (isOp("(")) {
      pos++;
      const v = expr();
      eat(")");
      return v;
    }
    throw new CalcError(`unexpected "${t.value}"`);
  };
  const value = expr();
  if (pos !== tokens.length) throw new CalcError(`unexpected "${tokens[pos].value}"`);
  return value;
}

export function evaluate(expression: string): number {
  const tokens = tokenize(normalize(expression));
  if (!tokens.length) throw new CalcError("empty expression");
  const value = parse(tokens);
  if (!Number.isFinite(value)) throw new CalcError("the result is not a finite number");
  return value;
}

export function formatNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e21) {
    return Math.abs(value) >= 10000 ? value.toLocaleString("en-US") : String(value);
  }
  return String(Number(value.toPrecision(12)));   // 0.1 + 0.2 -> 0.3, not 0.30000000000000004
}

/** True when the text is just an arithmetic expression (digits and at least one operator or function). */
export function looksLikeMath(text: string): boolean {
  const s = normalize(text);
  if (!/\d/.test(s) || !/[-+*/%^]|\*\*|\b(sqrt|log|ln|sin|cos|tan|exp|factorial|cbrt|racine)\b/.test(s)) return false;
  if (/[a-zA-Z]/.test(s.replace(/\b(sqrt|racine|cbrt|sin|cos|tan|asin|acos|atan|log|log10|log2|ln|exp|abs|round|floor|ceil|factorial|fact|pi|e|tau)\b/g, ""))) {
    return false;
  }
  try {
    evaluate(text);
    return true;
  } catch {
    return false;
  }
}

export function run(expression: string): ToolResult {
  const call = `Calculator(${expression.trim()})`;
  try {
    const shown = formatNumber(evaluate(expression));
    return result("calculator", call, { summary: `= ${shown}`, facts: [`${expression.trim()} = ${shown}`] });
  } catch (err) {
    return failed("calculator", call, (err as Error).message);
  }
}
