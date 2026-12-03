import React, { Component, type ErrorInfo, type ReactNode, useMemo } from 'react';
import { isValidSafePreviewUrl } from '@newview/engine/protocol';

export const MAX_PREVIEW_LINES = 2000;
export const MAX_PREVIEW_BYTES = 512 * 1024;
export const MAX_NESTING_DEPTH = 16;
export const MAX_INLINE_LINE_CHARS = 8192;
export const MAX_AST_NODES = 10_000;

const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const BIDI_CONTROL_RE = /[\u061C\u202A-\u202E\u2066-\u2069]/g;

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXT_RE.test(path);
}

export function stripBidiControls(input: string): { text: string; stripped: number } {
  let stripped = 0;
  const text = input.replace(BIDI_CONTROL_RE, () => {
    stripped++;
    return '';
  });
  return { text, stripped };
}

/**
 * Validates a Markdown link destination against a strict safe-scheme allowlist (`https:`, `http:`, `mailto:`).
 * Rejects control characters, backslashes, Bidi overrides, whitespace, protocol-relative `//`, and URLs > 2048 chars.
 * Never performs post-validation HTML entity decoding.
 */
export function sanitizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length > 2
      ? trimmed.slice(1, -1)
      : trimmed;
  if (!isValidSafePreviewUrl(unwrapped)) return null;
  return unwrapped;
}

export type MarkdownInlineNode =
  | { kind: 'text'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'strong'; children: MarkdownInlineNode[] }
  | { kind: 'em'; children: MarkdownInlineNode[] }
  | { kind: 'del'; children: MarkdownInlineNode[] }
  | { kind: 'link'; label: string; rawUrl: string; safeUrl: string | null }
  | { kind: 'image'; alt: string; rawUrl: string };

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null;

export type MarkdownBlockNode =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; sourceLine: number; children: MarkdownInlineNode[] }
  | { kind: 'code'; sourceLine: number; lang?: string; text: string; continuedFence?: boolean }
  | { kind: 'blockquote'; sourceLine: number; children: MarkdownBlockNode[] }
  | {
      kind: 'list';
      sourceLine: number;
      ordered: boolean;
      start?: number;
      items: Array<{ sourceLine: number; checked?: boolean; children: MarkdownBlockNode[] }>;
    }
  | {
      kind: 'table';
      sourceLine: number;
      headers: MarkdownInlineNode[][];
      aligns: MarkdownTableAlign[];
      rows: MarkdownInlineNode[][][];
    }
  | { kind: 'hr'; sourceLine: number }
  | { kind: 'paragraph'; sourceLine: number; children: MarkdownInlineNode[] };

export interface ParsedMarkdownResult {
  blocks: MarkdownBlockNode[];
  bidiStrippedCount: number;
  truncated: boolean;
  truncationReason?: string;
}

interface ParseBudget {
  nodes: number;
  truncated: boolean;
  reason?: string;
}

function consumeNode(budget: ParseBudget): boolean {
  if (budget.nodes >= MAX_AST_NODES) {
    budget.truncated = true;
    budget.reason ??= `Preview reached the ${MAX_AST_NODES}-node safety limit.`;
    return false;
  }
  budget.nodes++;
  return true;
}

/**
 * Strictly linear-time O(n) inline Markdown scanner (zero backtracking regexes).
 */
function parseInlineLinear(raw: string, budget: ParseBudget, depth = 0): MarkdownInlineNode[] {
  if (!raw) return [];
  if (raw.length > MAX_INLINE_LINE_CHARS || depth >= MAX_NESTING_DEPTH) {
    consumeNode(budget);
    return [{ kind: 'text', value: raw }];
  }

  const out: MarkdownInlineNode[] = [];
  let i = 0;
  const n = raw.length;
  let textBuf = '';

  const flushText = () => {
    if (textBuf.length > 0) {
      if (consumeNode(budget)) {
        out.push({ kind: 'text', value: textBuf });
      }
      textBuf = '';
    }
  };

  while (i < n) {
    if (budget.truncated) break;
    const ch = raw[i];

    // Backslash escape for ASCII punctuation
    if (ch === '\\' && i + 1 < n) {
      const next = raw[i + 1];
      if (next >= '!' && next <= '~' && !/[A-Za-z0-9]/.test(next)) {
        textBuf += next;
        i += 2;
        continue;
      }
    }

    // Inline code span: `...`
    if (ch === '`') {
      let tickCount = 1;
      while (i + tickCount < n && raw[i + tickCount] === '`') tickCount++;
      const delim = '`'.repeat(tickCount);
      const closeIdx = raw.indexOf(delim, i + tickCount);
      if (closeIdx !== -1) {
        flushText();
        const inner = raw.slice(i + tickCount, closeIdx);
        if (consumeNode(budget)) {
          out.push({ kind: 'code', value: inner.trim() || inner });
        }
        i = closeIdx + tickCount;
        continue;
      }
      textBuf += delim;
      i += tickCount;
      continue;
    }

    // Image `![alt](url)` or Link `[label](url)`
    if ((ch === '!' && i + 1 < n && raw[i + 1] === '[') || ch === '[') {
      const isImage = ch === '!';
      const labelStart = isImage ? i + 2 : i + 1;
      const closeBracket = raw.indexOf(']', labelStart);
      if (closeBracket !== -1 && closeBracket + 1 < n && raw[closeBracket + 1] === '(') {
        // Scan balanced parens linearly up to closing ')'
        let p = closeBracket + 2;
        let parenDepth = 0;
        let closeParen = -1;
        while (p < n) {
          const pc = raw[p];
          if (pc === '\\' && p + 1 < n) {
            p += 2;
            continue;
          }
          if (pc === '(') parenDepth++;
          else if (pc === ')') {
            if (parenDepth === 0) {
              closeParen = p;
              break;
            }
            parenDepth--;
          }
          p++;
        }
        if (closeParen !== -1) {
          flushText();
          const label = raw.slice(labelStart, closeBracket);
          const rawDestPart = raw.slice(closeBracket + 2, closeParen).trim();
          // Strip optional title `"..."` or `'...'` separated by whitespace
          let rawUrl = rawDestPart;
          const wsIdx = rawDestPart.search(/\s/);
          if (wsIdx > 0) {
            rawUrl = rawDestPart.slice(0, wsIdx);
          }
          if (consumeNode(budget)) {
            if (isImage) {
              out.push({ kind: 'image', alt: label.trim() || 'image', rawUrl });
            } else {
              const safeUrl = sanitizePreviewUrl(rawUrl);
              out.push({ kind: 'link', label: label || rawUrl, rawUrl, safeUrl });
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Strong `**...**` or `__...__`
    if ((ch === '*' && raw[i + 1] === '*') || (ch === '_' && raw[i + 1] === '_')) {
      const marker = ch + ch;
      const closeIdx = raw.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        flushText();
        const inner = raw.slice(i + 2, closeIdx);
        if (consumeNode(budget)) {
          out.push({ kind: 'strong', children: parseInlineLinear(inner, budget, depth + 1) });
        }
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough `~~...~~`
    if (ch === '~' && raw[i + 1] === '~') {
      const closeIdx = raw.indexOf('~~', i + 2);
      if (closeIdx > i + 2) {
        flushText();
        const inner = raw.slice(i + 2, closeIdx);
        if (consumeNode(budget)) {
          out.push({ kind: 'del', children: parseInlineLinear(inner, budget, depth + 1) });
        }
        i = closeIdx + 2;
        continue;
      }
    }

    // Emphasis `*...*` or `_..._` (strict O(n) boundary guards protect snake_case, globs `*.ts,*.js`, `src/*.ts`, and arithmetic `2 * 3 * 4`)
    if (ch === '*' || ch === '_') {
      const prev = i === 0 ? '' : raw[i - 1];
      const next = i + 1 < n ? raw[i + 1] : '';
      const validOpenBoundary =
        ch === '_'
          ? !prev || /[\s([{]/.test(prev)
          : !prev || /[\s([{'\"«—–-]/.test(prev);
      const isGlobAfterStar = ch === '*' && next === '.' && i + 2 < n && /[A-Za-z0-9]/.test(raw[i + 2]);
      if (validOpenBoundary && next && /\S/.test(next) && next !== ch && !isGlobAfterStar) {
        const closeIdx = raw.indexOf(ch, i + 1);
        if (closeIdx > i + 1) {
          const beforeClose = raw[closeIdx - 1];
          const afterClose = closeIdx + 1 < n ? raw[closeIdx + 1] : '';
          const afterPunct = closeIdx + 2 < n ? raw[closeIdx + 2] : '';
          const validCloseContent = /\S/.test(beforeClose) && beforeClose !== ch && afterClose !== ch;
          const validCloseBoundary =
            ch === '_'
              ? !afterClose || !/[A-Za-z0-9]/.test(afterClose)
              : !afterClose ||
                /[\s)\]}'\"»—–-]/.test(afterClose) ||
                (/[.,:;!?]/.test(afterClose) && (!afterPunct || /[\s)\]}'\"»—–-]/.test(afterPunct)));
          if (validCloseContent && validCloseBoundary) {
            flushText();
            const inner = raw.slice(i + 1, closeIdx);
            if (consumeNode(budget)) {
              out.push({ kind: 'em', children: parseInlineLinear(inner, budget, depth + 1) });
            }
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    textBuf += ch;
    i++;
  }

  flushText();
  return out;
}

function splitTableRowCells(line: string): string[] {
  const trimmed = line.trim();
  let start = 0;
  let end = trimmed.length;
  if (trimmed.startsWith('|')) start = 1;
  if (end > start && trimmed.endsWith('|') && trimmed[end - 2] !== '\\') end -= 1;
  const cells: string[] = [];
  let cur = '';
  for (let i = start; i < end; i++) {
    if (trimmed[i] === '\\' && i + 1 < end && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableDelimiterRow(line: string): MarkdownTableAlign[] | null {
  if (!line.includes('|') && !line.includes('-')) return null;
  const cells = splitTableRowCells(line);
  if (cells.length === 0) return null;
  const aligns: MarkdownTableAlign[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!c) return null;
    const leftColon = c.startsWith(':');
    const rightColon = c.endsWith(':');
    const mid = c.slice(leftColon ? 1 : 0, rightColon ? c.length - 1 : c.length);
    if (mid.length < 1) return null;
    for (let i = 0; i < mid.length; i++) {
      if (mid[i] !== '-') return null;
    }
    aligns.push(leftColon && rightColon ? 'center' : leftColon ? 'left' : rightColon ? 'right' : null);
  }
  return aligns;
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === ch) count++;
    else if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return false;
  }
  return count >= 3;
}

function detectFenceStart(line: string): { char: '`' | '~'; len: number; lang: string } | null {
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line[spaces] === ' ') spaces++;
  if (spaces >= 4 || spaces >= line.length) return null;
  const ch = line[spaces];
  if (ch !== '`' && ch !== '~') return null;
  let len = 0;
  while (spaces + len < line.length && line[spaces + len] === ch) len++;
  if (len < 3) return null;
  const info = line.slice(spaces + len).trim();
  if (ch === '`' && info.includes('`')) return null;
  return { char: ch, len, lang: info.split(/\s+/)[0] ?? '' };
}

function isFenceClose(line: string, char: '`' | '~', minLen: number): boolean {
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line[spaces] === ' ') spaces++;
  if (spaces >= 4 || spaces >= line.length || line[spaces] !== char) return false;
  let len = 0;
  while (spaces + len < line.length && line[spaces + len] === char) len++;
  return len >= minLen && line.slice(spaces + len).trim() === '';
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line[spaces] === ' ') spaces++;
  if (spaces >= 4) return null;
  let level = 0;
  while (spaces + level < line.length && level < 6 && line[spaces + level] === '#') level++;
  if (level === 0) return null;
  const afterHash = spaces + level;
  if (afterHash < line.length && line[afterHash] !== ' ' && line[afterHash] !== '\t') return null;
  let text = line.slice(afterHash).trim();
  // Strip optional closing `###`
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  if (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t') {
    text = text.slice(0, end).trim();
  }
  return { level: level as 1 | 2 | 3 | 4 | 5 | 6, text };
}

function matchListMarker(
  line: string,
): { indent: number; ordered: boolean; start: number; content: string; checked?: boolean } | null {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ') indent++;
  if (indent >= line.length) return null;
  const ch = line[indent];
  let rest = '';
  let ordered = false;
  let start = 1;
  if (ch === '-' || ch === '*' || ch === '+') {
    if (indent + 1 < line.length && (line[indent + 1] === ' ' || line[indent + 1] === '\t')) {
      rest = line.slice(indent + 2);
    } else if (indent + 1 === line.length) {
      rest = '';
    } else {
      return null;
    }
  } else if (ch >= '0' && ch <= '9') {
    let d = indent;
    while (d < line.length && d - indent < 9 && line[d] >= '0' && line[d] <= '9') d++;
    if (d < line.length && (line[d] === '.' || line[d] === ')') && (d + 1 === line.length || line[d + 1] === ' ' || line[d + 1] === '\t')) {
      ordered = true;
      start = Number(line.slice(indent, d)) || 1;
      rest = line.slice(d + 2);
    } else {
      return null;
    }
  } else {
    return null;
  }

  let checked: boolean | undefined;
  if (rest.startsWith('[ ] ') || rest === '[ ]') {
    checked = false;
    rest = rest.slice(4);
  } else if (rest.startsWith('[x] ') || rest.startsWith('[X] ') || rest === '[x]' || rest === '[X]') {
    checked = true;
    rest = rest.slice(4);
  }
  return { indent, ordered, start, content: rest, checked };
}

function parseBlocksLinear(
  lines: string[],
  startLine: number,
  budget: ParseBudget,
  depth: number,
  startsInCodeFence: boolean,
): MarkdownBlockNode[] {
  const blocks: MarkdownBlockNode[] = [];
  let i = 0;
  const total = lines.length;

  // If this excerpt starts inside an already-open fenced code block earlier in the file,
  // treat lines up to the closing fence (or end of slice) as a continued code block!
  if (startsInCodeFence && total > 0) {
    const codeLines: string[] = [];
    const blockStart = startLine;
    while (i < total) {
      const l = lines[i];
      if (isFenceClose(l, '`', 3) || isFenceClose(l, '~', 3)) {
        i++;
        break;
      }
      codeLines.push(l);
      i++;
    }
    if (consumeNode(budget)) {
      blocks.push({
        kind: 'code',
        sourceLine: blockStart,
        text: codeLines.join('\n'),
        continuedFence: true,
      });
    }
  }

  while (i < total) {
    if (budget.truncated) break;
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }

    const lineNum = startLine + i;

    // 1. Fenced code block
    const fence = detectFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < total && !isFenceClose(lines[i], fence.char, fence.len)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < total) i++; // consume closing fence
      if (consumeNode(budget)) {
        blocks.push({
          kind: 'code',
          sourceLine: lineNum,
          ...(fence.lang ? { lang: fence.lang } : {}),
          text: codeLines.join('\n'),
        });
      }
      continue;
    }

    // 2. ATX Heading
    const heading = matchHeading(line);
    if (heading) {
      if (consumeNode(budget)) {
        blocks.push({
          kind: 'heading',
          level: heading.level,
          sourceLine: lineNum,
          children: parseInlineLinear(heading.text, budget),
        });
      }
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(line)) {
      if (consumeNode(budget)) {
        blocks.push({ kind: 'hr', sourceLine: lineNum });
      }
      i++;
      continue;
    }

    // 4. Blockquote
    if (line.trimStart().startsWith('>') && depth < MAX_NESTING_DEPTH) {
      const quoteLines: string[] = [];
      while (i < total) {
        const trimmed = lines[i].trimStart();
        if (!trimmed.startsWith('>')) break;
        quoteLines.push(trimmed.startsWith('> ') ? trimmed.slice(2) : trimmed.slice(1));
        i++;
      }
      if (consumeNode(budget)) {
        blocks.push({
          kind: 'blockquote',
          sourceLine: lineNum,
          children: parseBlocksLinear(quoteLines, lineNum, budget, depth + 1, false),
        });
      }
      continue;
    }

    // 5. GFM Pipe Table (header row + delimiter row)
    if (i + 1 < total && line.includes('|')) {
      const aligns = parseTableDelimiterRow(lines[i + 1]);
      if (aligns && aligns.length > 0) {
        const rawHeaders = splitTableRowCells(line);
        if (rawHeaders.length === aligns.length || Math.abs(rawHeaders.length - aligns.length) <= 1) {
          const colCount = aligns.length;
          const headers: MarkdownInlineNode[][] = [];
          for (let c = 0; c < colCount; c++) {
            headers.push(parseInlineLinear(rawHeaders[c] ?? '', budget));
          }
          i += 2;
          const rows: MarkdownInlineNode[][][] = [];
          while (i < total && !budget.truncated) {
            const rowLine = lines[i];
            if (rowLine.trim() === '' || !rowLine.includes('|')) break;
            if (detectFenceStart(rowLine) || matchHeading(rowLine)) break;
            const rawCells = splitTableRowCells(rowLine);
            const rowCells: MarkdownInlineNode[][] = [];
            for (let c = 0; c < colCount; c++) {
              rowCells.push(parseInlineLinear(rawCells[c] ?? '', budget));
            }
            rows.push(rowCells);
            i++;
          }
          if (consumeNode(budget)) {
            blocks.push({ kind: 'table', sourceLine: lineNum, headers, aligns, rows });
          }
          continue;
        }
      }
    }

    // 6. Ordered / Unordered List
    const firstList = matchListMarker(line);
    if (firstList && depth < MAX_NESTING_DEPTH) {
      const ordered = firstList.ordered;
      const start = firstList.start;
      const baseIndent = firstList.indent;
      const items: Array<{ sourceLine: number; checked?: boolean; children: MarkdownBlockNode[] }> = [];
      while (i < total && !budget.truncated) {
        const m = matchListMarker(lines[i]);
        if (!m || m.ordered !== ordered || Math.abs(m.indent - baseIndent) > 2) break;
        const itemLineNum = startLine + i;
        const itemLines: string[] = [m.content];
        i++;
        while (i < total) {
          const next = lines[i];
          if (next.trim() === '') break;
          const nextMarker = matchListMarker(next);
          if (nextMarker && Math.abs(nextMarker.indent - baseIndent) <= 2) break;
          if (next.startsWith('  ') || next.startsWith('\t')) {
            itemLines.push(next.replace(/^(?: {2}|\t)/, ''));
            i++;
          } else {
            break;
          }
        }
        items.push({
          sourceLine: itemLineNum,
          ...(m.checked !== undefined ? { checked: m.checked } : {}),
          children: parseBlocksLinear(itemLines, itemLineNum, budget, depth + 1, false),
        });
      }
      if (consumeNode(budget)) {
        blocks.push({
          kind: 'list',
          sourceLine: lineNum,
          ordered,
          ...(ordered && start !== 1 ? { start } : {}),
          items,
        });
      }
      continue;
    }

    // 7. Paragraph (accumulate until blank line or next block opener)
    const paraLines: string[] = [line];
    i++;
    while (i < total) {
      const next = lines[i];
      if (next.trim() === '') break;
      if (
        detectFenceStart(next) ||
        matchHeading(next) ||
        isHorizontalRule(next) ||
        next.trimStart().startsWith('>') ||
        matchListMarker(next) ||
        (i + 1 < total && next.includes('|') && parseTableDelimiterRow(lines[i + 1]) !== null)
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    if (consumeNode(budget)) {
      blocks.push({
        kind: 'paragraph',
        sourceLine: lineNum,
        children: parseInlineLinear(paraLines.join('\n'), budget),
      });
    }
  }

  return blocks;
}

export function parseMarkdownAst(
  rawLines: string[],
  options: { startLine?: number; startsInCodeFence?: boolean } = {},
): ParsedMarkdownResult {
  const startLine = Math.max(1, options.startLine ?? 1);
  let bidiStrippedCount = 0;
  let truncated = false;
  let truncationReason: string | undefined;

  const cleanLines: string[] = [];
  let totalBytes = 0;
  const maxLines = Math.min(rawLines.length, MAX_PREVIEW_LINES);
  if (rawLines.length > MAX_PREVIEW_LINES) {
    truncated = true;
    truncationReason = `Preview capped at ${MAX_PREVIEW_LINES} lines.`;
  }

  for (let i = 0; i < maxLines; i++) {
    const strippedLine = rawLines[i].replace(/\r?\n$/, '');
    const bidi = stripBidiControls(strippedLine);
    bidiStrippedCount += bidi.stripped;
    totalBytes += bidi.text.length + 1;
    if (totalBytes > MAX_PREVIEW_BYTES) {
      truncated = true;
      truncationReason = `Preview capped at ${Math.round(MAX_PREVIEW_BYTES / 1024)} KiB.`;
      break;
    }
    cleanLines.push(bidi.text);
  }

  const budget: ParseBudget = { nodes: 0, truncated, reason: truncationReason };
  const blocks = parseBlocksLinear(cleanLines, startLine, budget, 0, options.startsInCodeFence === true);
  return {
    blocks,
    bidiStrippedCount,
    truncated: budget.truncated,
    truncationReason: budget.reason,
  };
}

class MarkdownErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: ReactNode; children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }
  override componentDidCatch(_err: Error, _info: ErrorInfo): void {
    // Fallback renders raw source safely
  }
  override render(): ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function renderInlineNodes(
  nodes: MarkdownInlineNode[],
  onCopyUrl?: (url: string) => void,
): ReactNode {
  return nodes.map((node, idx) => {
    switch (node.kind) {
      case 'text':
        return <React.Fragment key={idx}>{node.value}</React.Fragment>;
      case 'code':
        return (
          <code key={idx} className="nv-md-code-inline">
            {node.value}
          </code>
        );
      case 'strong':
        return <strong key={idx}>{renderInlineNodes(node.children, onCopyUrl)}</strong>;
      case 'em':
        return <em key={idx}>{renderInlineNodes(node.children, onCopyUrl)}</em>;
      case 'del':
        return <del key={idx}>{renderInlineNodes(node.children, onCopyUrl)}</del>;
      case 'image':
        return (
          <span key={idx} className="nv-md-blocked-img" title="External media is blocked in sanitized preview">
            [Image: {node.alt} — external media blocked]
          </span>
        );
      case 'link':
        if (node.safeUrl) {
          return (
            <span key={idx} className="nv-md-link-badge" title={node.safeUrl}>
              <span>{node.label}</span>
              <span className="nv-md-link-url">({node.safeUrl})</span>
              {onCopyUrl && (
                <button
                  type="button"
                  className="nv-md-copy-url-btn"
                  onClick={() => onCopyUrl(node.safeUrl!)}
                  aria-label={`Copy URL ${node.safeUrl}`}
                >
                  Copy URL
                </button>
              )}
            </span>
          );
        }
        return (
          <span key={idx} className="nv-md-unsafe-link" title="Unsafe or relative link scheme rendered inert">
            {node.label} ({node.rawUrl})
          </span>
        );
    }
  });
}

function alignClass(align: MarkdownTableAlign): string | undefined {
  if (align === 'left') return 'nv-md-align-left';
  if (align === 'center') return 'nv-md-align-center';
  if (align === 'right') return 'nv-md-align-right';
  return undefined;
}

function renderBlockNodes(
  blocks: MarkdownBlockNode[],
  onCopyUrl?: (url: string) => void,
  topLevel = true,
  showLineChips = true,
): ReactNode {
  return blocks.map((block, idx) => {
    let inner: ReactNode;
    switch (block.kind) {
      case 'heading': {
        const children = renderInlineNodes(block.children, onCopyUrl);
        if (block.level === 1) inner = <h1 className="nv-md-h1">{children}</h1>;
        else if (block.level === 2) inner = <h2 className="nv-md-h2">{children}</h2>;
        else if (block.level === 3) inner = <h3 className="nv-md-h3">{children}</h3>;
        else if (block.level === 4) inner = <h4 className="nv-md-h4">{children}</h4>;
        else if (block.level === 5) inner = <h5 className="nv-md-h5">{children}</h5>;
        else inner = <h6 className="nv-md-h6">{children}</h6>;
        break;
      }
      case 'code':
        inner = (
          <pre className="nv-md-code-block">
            {block.continuedFence && (
              <div className="nv-md-fence-note">Continued from an earlier fenced code block</div>
            )}
            <code>{block.text}</code>
          </pre>
        );
        break;
      case 'blockquote':
        inner = (
          <blockquote className="nv-md-quote">
            {renderBlockNodes(block.children, onCopyUrl, false)}
          </blockquote>
        );
        break;
      case 'list': {
        const listItems = block.items.map((item, ii) => (
          <li key={ii} data-source-line={item.sourceLine}>
            {item.checked !== undefined && (
              <span className="nv-md-task-box" aria-label={item.checked ? 'Checked' : 'Unchecked'}>
                {item.checked ? '[x]' : '[ ]'}{' '}
              </span>
            )}
            {renderBlockNodes(item.children, onCopyUrl, false)}
          </li>
        ));
        inner = block.ordered ? (
          <ol className="nv-md-list" start={block.start}>
            {listItems}
          </ol>
        ) : (
          <ul className="nv-md-list">{listItems}</ul>
        );
        break;
      }
      case 'table':
        inner = (
          <div className="nv-md-table-wrap">
            <table className="nv-md-table">
              <thead>
                <tr>
                  {block.headers.map((h, ci) => (
                    <th key={ci} className={alignClass(block.aligns[ci] ?? null)}>
                      {renderInlineNodes(h, onCopyUrl)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} className={alignClass(block.aligns[ci] ?? null)}>
                        {renderInlineNodes(cell, onCopyUrl)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        break;
      case 'hr':
        inner = <hr className="nv-md-hr" />;
        break;
      case 'paragraph':
        inner = <p className="nv-md-p">{renderInlineNodes(block.children, onCopyUrl)}</p>;
        break;
    }

    if (!topLevel || !showLineChips) {
      return (
        <div key={idx} data-source-line={block.sourceLine}>
          {inner}
        </div>
      );
    }

    return (
      <div key={idx} className="nv-md-block-row" data-source-line={block.sourceLine}>
        <span className="nv-md-line-chip" title={`Source line ${block.sourceLine}`}>
          L{block.sourceLine}
        </span>
        <div className="nv-md-block-content">{inner}</div>
      </div>
    );
  });
}

export function MarkdownPreviewView({
  lines,
  startLine = 1,
  blob,
  label,
  isPartial = false,
  startsInCodeFence = false,
  onCopyUrl,
  onExpandFullFile,
}: {
  lines: string[];
  startLine?: number;
  blob?: string;
  label: string;
  isPartial?: boolean;
  startsInCodeFence?: boolean;
  onCopyUrl?: (url: string) => void;
  onExpandFullFile?: () => void;
}) {
  const parsed = useMemo(
    () => parseMarkdownAst(lines, { startLine, startsInCodeFence }),
    [lines, startLine, startsInCodeFence],
  );

  const fallback = (
    <pre className="nv-code-preview">{lines.map(l => l.replace(/\r?\n$/, '')).join('\n')}</pre>
  );

  return (
    <div className="nv-md-pane">
      <div className="nv-md-provenance">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong>{label}</strong>
          {blob && <span className="nv-pill" title={`Git blob ${blob}`}>{blob.slice(0, 7)}</span>}
          <span className="nv-pill">Sanitized Markdown</span>
          {parsed.bidiStrippedCount > 0 && (
            <span className="nv-pill nv-pill-warn">
              {parsed.bidiStrippedCount} Bidi control char{parsed.bidiStrippedCount === 1 ? '' : 's'} stripped
            </span>
          )}
          {parsed.truncated && (
            <span className="nv-pill nv-pill-warn">{parsed.truncationReason ?? 'Preview truncated'}</span>
          )}
        </div>
        {isPartial && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>
              Partial excerpt (L{startLine}–L{startLine + Math.max(0, lines.length - 1)})
            </span>
            {onExpandFullFile && (
              <button type="button" className="nv-btn-ghost" onClick={onExpandFullFile}>
                Full file
              </button>
            )}
          </div>
        )}
      </div>

      {lines.length === 0 ? (
        <div style={{ padding: '12px', fontSize: 12.5, color: 'var(--nv-muted)' }}>
          Empty side (no lines).
        </div>
      ) : (
        <MarkdownErrorBoundary fallback={fallback}>
          <div className="nv-md-body">{renderBlockNodes(parsed.blocks, onCopyUrl, true, true)}</div>
        </MarkdownErrorBoundary>
      )}
    </div>
  );
}

/**
 * Sanitized O(n) Markdown renderer for walkthrough step prose, test notes, and decision reasons.
 * Renders without source line-number gutters, blocks external images, strips Bidi controls,
 * and renders safe links as inert badges with explicit `Copy URL` actions.
 */
export function MarkdownProse({
  text,
  onCopyUrl,
  className,
}: {
  text: string;
  onCopyUrl?: (url: string) => void;
  className?: string;
}) {
  const parsed = useMemo(() => parseMarkdownAst(text.split(/\r?\n/)), [text]);
  const fallback = <p className={className ? `nv-prose ${className}` : 'nv-prose'}>{text}</p>;
  return (
    <MarkdownErrorBoundary key={text} fallback={fallback}>
      <div className={className ? `nv-md-prose ${className}` : 'nv-md-prose'}>
        {renderBlockNodes(parsed.blocks, onCopyUrl, true, false)}
      </div>
    </MarkdownErrorBoundary>
  );
}
