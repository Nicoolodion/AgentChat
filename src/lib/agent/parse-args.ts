export type ParsedArgs =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Repair a string that looks like a JSON object but has common model-output
 * defects (trailing commas, unquoted keys, single quotes, JS-style comments,
 * `undefined` values, markdown fences). Returns a repaired candidate or null.
 *
 * These are the defects seen from providers/gateways when a model emits tool
 * arguments as a plain object literal instead of strict JSON. Each step is
 * cheap and only runs if the previous parse failed.
 */
export function repairToolArgs(raw: string): Record<string, unknown> | null {
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      return JSON.parse(s) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  let candidate = raw.trim();
  // Some models emit the arguments wrapped in markdown code fences.
  const fenceMatch = candidate.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  if (fenceMatch) candidate = fenceMatch[1]!.trim();

  let parsed = tryParse(candidate);
  if (parsed) return parsed;

  // Object extraction: find the outermost {...} span and parse just that.
  const objStart = candidate.indexOf("{");
  const objEnd = candidate.lastIndexOf("}");
  if (objStart !== -1 && objEnd > objStart) {
    const span = candidate.slice(objStart, objEnd + 1);
    parsed = tryParse(span);
    if (parsed) return parsed;
    candidate = span;
  }

  // Repair passes (each one idempotent, applied to the current candidate).
  const repairs: Array<(s: string) => string> = [
    // Trailing commas before } or ] — the single most common defect.
    (s) => s.replace(/,\s*([}\]])/g, "$1"),
    // Single-quoted strings → double-quoted (only outside of double-quoted
    // regions, to avoid corrupting escaped sequences).
    (s) => convertSingleQuotes(s),
    // Unquoted keys → quoted.
    (s) =>
      s.replace(
        /([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)/g,
        (_, open, key, colon) => `${open}"${key}"${colon}`,
      ),
    // JS `undefined` → null.
    (s) => s.replace(/\bundefined\b/g, "null"),
    // Strip // line comments and /* ... */ block comments.
    (s) => s.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""),
  ];

  for (const repair of repairs) {
    const next = repair(candidate);
    if (next === candidate) continue;
    parsed = tryParse(next);
    if (parsed) return parsed;
    candidate = next;
  }

  return null;
}

/**
 * Convert single-quoted string literals to double-quoted, skipping text that
 * lives inside an already-double-quoted string and skipping escaped quotes.
 * Handles `'...'` including inner escaped `\'`.
 */
function convertSingleQuotes(s: string): string {
  let out = "";
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '"') {
      if (!inDouble) {
        inDouble = true;
      } else if (s[i - 1] !== "\\") {
        inDouble = false;
      }
      out += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      // Scan ahead for the closing unescaped single quote.
      let j = i + 1;
      let body = "";
      while (j < s.length) {
        if (s[j] === "\\" && j + 1 < s.length) {
          body += s[j]! + s[j + 1]!;
          j += 2;
          continue;
        }
        if (s[j] === "'") break;
        body += s[j]!;
        j++;
      }
      if (j < s.length) {
        // Found a closing quote: emit a double-quoted literal, escaping any
        // inner double quotes.
        const escaped = body.replace(/\\(['"])/g, (_m, q) => q).replace(/"/g, '\\"');
        out += `"${escaped}"`;
        i = j;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseToolArgs(raw: string): ParsedArgs {
  const parsed = repairToolArgs(raw);
  if (parsed === null) {
    return { ok: false, error: "Failed to parse tool-call arguments as JSON." };
  }
  return { ok: true, args: parsed };
}

export function safeParseArgs(raw: string): Record<string, unknown> {
  const result = parseToolArgs(raw);
  return result.ok ? result.args : {};
}
