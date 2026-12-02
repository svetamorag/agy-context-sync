import { ModelValidationError } from "./types.js";

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  data: Record<string, unknown>;
  /** 1-indexed line number for each frontmatter key */
  lineMap: Record<string, number>;
  /** Body after closing `---` (with LF normalized, leading blank line trimmed once) */
  body: string;
  /** 1-indexed line where body begins */
  bodyStartLine: number;
}

function unquoteScalar(raw: string, file: string, lineNum: number): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return "";

  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw new ModelValidationError(file, "Unterminated double-quoted string in frontmatter", lineNum);
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }

  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw new ModelValidationError(file, "Unterminated single-quoted string in frontmatter", lineNum);
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  // Strip unquoted trailing inline comment (` # ...`)
  const commentIdx = trimmed.search(/\s+#/);
  const cleaned = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();

  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null" || cleaned === "~") return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(cleaned)) {
    return Number(cleaned);
  }
  return cleaned;
}

function parseInlineArray(raw: string, file: string, lineNum: number): unknown[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];

  const items: unknown[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      items.push(unquoteScalar(cur, file, lineNum));
      cur = "";
      continue;
    }
    cur += ch;
  }

  if (quote) {
    throw new ModelValidationError(file, "Unterminated quoted value inside inline array", lineNum);
  }
  if (cur.trim() !== "") {
    items.push(unquoteScalar(cur, file, lineNum));
  }
  return items;
}

/**
 * Parse YAML frontmatter from a Markdown document with exact 1-indexed line reporting.
 */
export function parseFrontmatter(content: string, file = "<memory>"): ParsedFrontmatter {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  if (lines[0]?.trim() !== "---") {
    return {
      hasFrontmatter: false,
      data: {},
      lineMap: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "---" || trimmed === "...") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    throw new ModelValidationError(
      file,
      "Unclosed YAML frontmatter (missing closing '---')",
      1,
    );
  }

  const data: Record<string, unknown> = {};
  const lineMap: Record<string, number> = {};

  let i = 1;
  while (i < endIdx) {
    const rawLine = lines[i]!;
    const lineNum = i + 1;
    const trimmed = rawLine.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const match = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(rawLine);
    if (!match) {
      throw new ModelValidationError(
        file,
        `Invalid frontmatter syntax: "${trimmed}"`,
        lineNum,
      );
    }

    const key = match[1]!;
    const rest = match[2]!.trim();
    lineMap[key] = lineNum;

    // Strip inline comment outside quotes for checking block indicators / arrays
    const restWithoutComment = stripInlineComment(rest);

    // Block scalar (| or > or |- or >-)
    if (/^[|>][+-]?$/.test(restWithoutComment)) {
      const folded = restWithoutComment.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      i++;
      while (i < endIdx) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indent = nextLine.length - nextLine.trimStart().length;
        if (indent === 0) break;
        if (baseIndent === null) baseIndent = indent;
        blockLines.push(nextLine.slice(Math.min(indent, baseIndent)));
        i++;
      }
      // Trim trailing empty lines
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      data[key] = folded ? blockLines.join(" ").trim() : blockLines.join("\n");
      continue;
    }

    // Inline array: [a, b]
    if (restWithoutComment.startsWith("[")) {
      if (!restWithoutComment.endsWith("]")) {
        throw new ModelValidationError(file, `Unclosed inline array for "${key}"`, lineNum);
      }
      data[key] = parseInlineArray(restWithoutComment, file, lineNum);
      i++;
      continue;
    }

    // Empty value -> check for block list (`  - item`) on subsequent lines
    if (restWithoutComment === "") {
      const list: unknown[] = [];
      let j = i + 1;
      while (j < endIdx) {
        const subLine = lines[j]!;
        const subTrim = subLine.trim();
        if (subTrim === "" || subTrim.startsWith("#")) {
          j++;
          continue;
        }
        const itemMatch = /^\s*-\s+(.*)$/.exec(subLine);
        if (!itemMatch) break;
        list.push(unquoteScalar(itemMatch[1]!, file, j + 1));
        j++;
      }
      data[key] = list.length > 0 ? list : "";
      i = j;
      continue;
    }

    data[key] = unquoteScalar(rest, file, lineNum);
    i++;
  }

  let bodyLines = lines.slice(endIdx + 1);
  let bodyStartLine = endIdx + 2;
  // Preserve content after frontmatter without artificial leading extra blank lines
  if (bodyLines.length > 0 && bodyLines[0] === "") {
    bodyLines = bodyLines.slice(1);
    bodyStartLine++;
  }

  return {
    hasFrontmatter: true,
    data,
    lineMap,
    body: bodyLines.join("\n"),
    bodyStartLine,
  };
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

/**
 * Safely format a YAML scalar string. Always quotes if the string contains
 * YAML-significant characters, leading/trailing whitespace, or looks like a bool/number.
 */
export function formatYamlString(value: string, forceQuote = false): string {
  const needsQuote =
    forceQuote ||
    value === "" ||
    /^\s|\s$/.test(value) ||
    /[:#\[\]{}&*!|>'"%@`,?]/.test(value) ||
    /^[-+]/.test(value) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(value) ||
    /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) ||
    value.includes("\n");

  if (!needsQuote) {
    return value;
  }
  return JSON.stringify(value);
}

export interface YamlField {
  key: string;
  value: string | boolean | number | string[];
  /** Force double quotes on string scalar */
  quote?: boolean;
  /** Render string arrays as block list instead of inline */
  blockArray?: boolean;
}

/**
 * Deterministically serialize an ordered list of frontmatter fields to YAML.
 */
export function serializeFrontmatter(fields: YamlField[]): string {
  if (fields.length === 0) return "";
  const lines: string[] = ["---"];
  for (const field of fields) {
    const { key, value, quote, blockArray } = field;
    if (typeof value === "boolean" || typeof value === "number") {
      lines.push(`${key}: ${String(value)}`);
    } else if (typeof value === "string") {
      lines.push(`${key}: ${formatYamlString(value, quote)}`);
    } else if (Array.isArray(value)) {
      if (blockArray) {
        lines.push(`${key}:`);
        for (const item of value) {
          lines.push(`  - ${formatYamlString(item, true)}`);
        }
      } else {
        const rendered = value.map((item) => formatYamlString(item, quote)).join(", ");
        lines.push(`${key}: [${rendered}]`);
      }
    }
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}
