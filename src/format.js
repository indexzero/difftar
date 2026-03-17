/**
 * Unified diff output formatting for npm-diff-worker.
 *
 * Produces git-compatible unified diff output matching npm diff's format.
 * Handles binary files, added/deleted files, and the /dev/null convention.
 *
 * Output format follows git unified diff conventions:
 * - `diff --git a/file b/file` header
 * - `new file mode` / `deleted file mode` markers
 * - `--- a/file` and `+++ b/file` lines
 * - Hunk headers with line ranges
 *
 * @module format
 */

import { shouldPrintPatch } from './binary.js';
import { areIdentical, computeTokenChanges, computeLineChanges, computeDiff, decodeBytes, diffTokens, hasChanges, normalizeLineEndings } from './diff.js';

/**
 * Return the length of the longest line in a string.
 * Single-pass scan, no allocations.
 * @param {string} content
 * @returns {number}
 */
function maxLineLength(content) {
  if (!content) return 0;
  let max = 0;
  let lineStart = 0;
  for (let i = 0; i <= content.length; i++) {
    if (i === content.length || content[i] === '\n') {
      const len = i - lineStart;
      if (len > max) max = len;
      lineStart = i + 1;
    }
  }
  return max;
}

/**
 * Formatting options for diff output.
 * @typedef {Object} FormatOptions
 * @property {boolean} [nameOnly] - Only show file names, not content (--diff-name-only)
 * @property {boolean} [text] - Treat all files as text (--diff-text)
 * @property {boolean} [noPrefix] - Remove a/ b/ prefixes (--diff-no-prefix)
 * @property {string} [srcPrefix] - Source prefix (default: 'a/')
 * @property {string} [dstPrefix] - Destination prefix (default: 'b/')
 * @property {number} [context] - Number of context lines (default: 3)
 * @property {boolean} [ignoreAllSpace] - Ignore all whitespace changes
 * @property {boolean} [ignoreSpaceChange] - Ignore changes in whitespace amount
 * @property {boolean} [structured] - Return structured per-file diff data with change pairs
 * @property {'lines'|'tokens'|'auto'} [diffMode] - Diff mode: 'lines', 'tokens', or 'auto' (default: 'auto' — token-diff for long-line files, unified for normal files)
 * @property {number} [longLineThreshold] - Line length threshold for auto token-diff (default: 500)
 * @property {number} [minifiedMinSize] - Minimum file size for long-line heuristic (default: 5000)
 * @property {number} [tokenDiffContext] - Characters of context around token-diff changes (default: 40)
 */

/**
 * Result of formatting a complete diff.
 * @typedef {Object} FormatResult
 * @property {string} output - The formatted diff output
 * @property {number} filesChanged - Number of files with changes
 * @property {number} filesAdded - Number of files added
 * @property {number} filesDeleted - Number of files deleted
 */

/**
 * Format a binary file diff header.
 *
 * Binary files show only the header without content diff.
 * Matches git/npm diff behavior for binary files.
 *
 * @param {string} path - File path
 * @param {'modified' | 'added' | 'deleted'} status - Change type
 * @param {FormatOptions} [options] - Format options
 * @returns {string} Formatted binary file header
 *
 * @example
 * ```
 * diff --git a/image.png b/image.png
 * index 0000000..0000000 100644
 * Binary files a/image.png and b/image.png differ
 * ```
 */
export function formatBinaryHeader(path, status, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;

  const lines = [];

  // Git-style header
  lines.push(`diff --git ${srcPfx}${path} ${dstPfx}${path}`);

  switch (status) {
    case 'added':
      lines.push('new file mode 100644');
      lines.push('index 0000000..0000000');
      lines.push(`Binary files /dev/null and ${dstPfx}${path} differ`);
      break;

    case 'deleted':
      lines.push('deleted file mode 100644');
      lines.push('index 0000000..0000000');
      lines.push(`Binary files ${srcPfx}${path} and /dev/null differ`);
      break;

    case 'modified':
    default:
      lines.push('index 0000000..0000000 100644');
      lines.push(`Binary files ${srcPfx}${path} and ${dstPfx}${path} differ`);
      break;
  }

  return lines.join('\n') + '\n';
}

/**
 * Format a text file diff.
 *
 * Takes the raw jsdiff output and reformats it to match npm diff style.
 * jsdiff's createTwoFilesPatch already produces most of the correct format,
 * but we need to add the git-style "diff --git" header line.
 *
 * @param {string} path - File path
 * @param {string} patch - Raw patch from jsdiff
 * @param {'modified' | 'added' | 'deleted'} status - Change type
 * @param {FormatOptions} [options] - Format options
 * @returns {string} Formatted diff output
 */
export function formatTextDiff(path, patch, status, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;

  const lines = [];

  // Git-style header
  lines.push(`diff --git ${srcPfx}${path} ${dstPfx}${path}`);

  // File mode and index lines based on status
  switch (status) {
    case 'added':
      lines.push('new file mode 100644');
      lines.push('index 0000000..0000000');
      break;
    case 'deleted':
      lines.push('deleted file mode 100644');
      lines.push('index 0000000..0000000');
      break;
    default:
      // Modified files include file mode in index line
      lines.push('index 0000000..0000000 100644');
      break;
  }

  // The patch from jsdiff already includes --- and +++ lines
  // We just need to append it
  lines.push(patch.trim());

  return lines.join('\n') + '\n';
}

/**
 * Format output for name-only mode.
 *
 * Lists only file names that have changes, one per line.
 * Matches --diff-name-only behavior.
 *
 * @param {string[]} paths - Array of changed file paths
 * @returns {string} Newline-separated list of paths
 */
export function formatNameOnly(paths) {
  if (paths.length === 0) {
    return '';
  }
  return paths.join('\n') + '\n';
}

/**
 * Structured per-file diff with change pairs.
 * @typedef {Object} StructuredFileDiff
 * @property {string} path
 * @property {'modified'|'added'|'deleted'|'unchanged'} status
 * @property {boolean} isBinary
 * @property {Array<import('./diff.js').TokenChange | import('./diff.js').LineChange>} changes
 * @property {'line'|'token'} [diffLevel]
 */

/**
 * Build the git-style header lines for a file diff.
 *
 * @param {string} path - File path
 * @param {'modified' | 'added' | 'deleted'} status - Change type
 * @param {string} srcPfx - Source prefix
 * @param {string} dstPfx - Destination prefix
 * @returns {string[]} Header lines
 */
function buildDiffHeader(path, status, srcPfx, dstPfx) {
  const lines = [];
  lines.push(`diff --git ${srcPfx}${path} ${dstPfx}${path}`);
  switch (status) {
    case 'added':
      lines.push('new file mode 100644');
      lines.push('index 0000000..0000000');
      break;
    case 'deleted':
      lines.push('deleted file mode 100644');
      lines.push('index 0000000..0000000');
      break;
    default:
      lines.push('index 0000000..0000000 100644');
      break;
  }
  return lines;
}

/**
 * Format a token-diff style text output for a single file.
 *
 * Uses source-code-aware tokenization to find differences, then renders them
 * as inline [-removed-]{+added+} markers with surrounding context.
 *
 * @param {string} path - File path
 * @param {string} oldContent - Old file content
 * @param {string} newContent - New file content
 * @param {'modified' | 'added' | 'deleted'} status - Change type
 * @param {FormatOptions} [options] - Format options
 * @returns {string} Token-diff formatted text with diff --git header
 */
function formatTokenDiffText(path, oldContent, newContent, status, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false,
    tokenDiffContext = 40
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;

  const lines = buildDiffHeader(path, status, srcPfx, dstPfx);
  lines.push(`--- ${oldContent === '' ? '/dev/null' : `${srcPfx}${path}`}`);
  lines.push(`+++ ${newContent === '' ? '/dev/null' : `${dstPfx}${path}`}`);

  // Pure addition
  if (oldContent === '') {
    lines.push(`{+${newContent}+}`);
    return lines.join('\n') + '\n';
  }

  // Pure deletion
  if (newContent === '') {
    lines.push(`[-${oldContent}-]`);
    return lines.join('\n') + '\n';
  }

  const oldNormalized = normalizeLineEndings(oldContent);
  const newNormalized = normalizeLineEndings(newContent);

  if (oldNormalized === newNormalized) {
    return '';
  }

  const rawChanges = diffTokens(oldNormalized, newNormalized);

  // Build segments: each is either an unchanged text block or an inline change marker
  /** @type {Array<{type: 'unchanged'|'change', text: string}>} */
  const segments = [];

  let i = 0;
  while (i < rawChanges.length) {
    const seg = rawChanges[i];
    if (seg.removed) {
      const next = rawChanges[i + 1];
      if (next && next.added) {
        segments.push({ type: 'change', text: `[-${seg.value}-]{+${next.value}+}` });
        i += 2;
      } else {
        segments.push({ type: 'change', text: `[-${seg.value}-]` });
        i++;
      }
    } else if (seg.added) {
      segments.push({ type: 'change', text: `{+${seg.value}+}` });
      i++;
    } else {
      segments.push({ type: 'unchanged', text: seg.value });
      i++;
    }
  }

  // Apply context truncation to unchanged segments
  const outputParts = [];
  for (let j = 0; j < segments.length; j++) {
    const seg = segments[j];
    if (seg.type === 'change') {
      outputParts.push(seg.text);
    } else {
      const hasPrevChange = j > 0 && segments[j - 1].type === 'change';
      const hasNextChange = j < segments.length - 1 && segments[j + 1].type === 'change';
      const text = seg.text;

      if (text.length <= tokenDiffContext * 2) {
        outputParts.push(text);
      } else if (hasPrevChange && hasNextChange) {
        outputParts.push(text.slice(0, tokenDiffContext) + '...' + text.slice(-tokenDiffContext));
      } else if (hasPrevChange) {
        outputParts.push(text.slice(0, tokenDiffContext) + '...');
      } else if (hasNextChange) {
        outputParts.push('...' + text.slice(-tokenDiffContext));
      } else {
        outputParts.push(text.slice(0, tokenDiffContext) + '...');
      }
    }
  }

  lines.push(outputParts.join(''));
  return lines.join('\n') + '\n';
}

/**
 * Detect whether a file should use token-diff based on long-line heuristic.
 *
 * @param {string} oldContent - Old file content
 * @param {string} newContent - New file content
 * @param {number} longLineThreshold - Max line length before switching to token-diff
 * @param {number} minifiedMinSize - Min file size for the heuristic to apply
 * @returns {boolean}
 */
function detectLongLines(oldContent, newContent, longLineThreshold, minifiedMinSize) {
  return (maxLineLength(oldContent) > longLineThreshold || maxLineLength(newContent) > longLineThreshold) &&
    (oldContent.length > minifiedMinSize || newContent.length > minifiedMinSize);
}

/**
 * Format a complete diff between two file trees.
 *
 * This is the main formatting function that processes all files
 * and produces the complete unified diff output.
 *
 * @param {Map<string, Uint8Array>} leftTree - Old file tree
 * @param {Map<string, Uint8Array>} rightTree - New file tree
 * @param {FormatOptions} [options] - Format options
 * @returns {FormatResult} Formatted diff with statistics
 *
 * @example
 * ```js
 * const leftFiles = await extractTarball(leftStream);
 * const rightFiles = await extractTarball(rightStream);
 *
 * const { output, filesChanged } = formatDiff(leftFiles, rightFiles, {
 *   context: 3
 * });
 *
 * console.log(output);
 * console.log(`${filesChanged} files changed`);
 * ```
 */
export function formatDiff(leftTree, rightTree, options = {}) {
  const {
    nameOnly = false,
    text = false,
    structured = false,
    diffMode = 'auto',
    longLineThreshold = 500,
    minifiedMinSize = 5000,
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;

  // Collect all unique paths
  const allPaths = new Set([...leftTree.keys(), ...rightTree.keys()]);

  // Sort paths for consistent output
  const sortedPaths = [...allPaths].sort();

  /** @type {string[]} */
  const outputParts = [];

  /** @type {string[]} */
  const changedPaths = [];

  /** @type {StructuredFileDiff[]} */
  const files = [];

  let filesAdded = 0;
  let filesDeleted = 0;

  for (const path of sortedPaths) {
    const left = leftTree.get(path);
    const right = rightTree.get(path);

    // Determine change status
    /** @type {'modified' | 'added' | 'deleted' | 'unchanged'} */
    let status;

    if (left && right) {
      status = 'modified';
    } else if (right) {
      status = 'added';
      filesAdded++;
    } else if (left) {
      status = 'deleted';
      filesDeleted++;
    } else {
      continue; // Should never happen
    }

    // Check if binary
    const isBinary = !shouldPrintPatch(path, { text });

    // For modified files, check if they're actually different
    if (status === 'modified' && left && right) {
      if (areIdentical(left, right)) {
        status = 'unchanged';
        if (structured) {
          files.push({ path, status: 'unchanged', isBinary: false, changes: [] });
        }
        continue; // Skip unchanged files in output
      }
    }

    // Track changed path
    changedPaths.push(path);

    // Decode content once — all subsequent operations use these strings
    const oldContent = !isBinary && left ? decodeBytes(left) : '';
    const newContent = !isBinary && right ? decodeBytes(right) : '';

    // Long-line heuristic (shared by structured + auto diff mode).
    const hasLongLines = !isBinary && status === 'modified' &&
      detectLongLines(oldContent, newContent, longLineThreshold, minifiedMinSize);

    // Build structured entry if requested
    if (structured) {
      if (isBinary) {
        files.push({ path, status, isBinary: true, changes: [] });
      } else {
        let changes;
        /** @type {'line'|'token'} */
        let diffLevel;
        if (status === 'added') {
          changes = [{ removed: '', added: newContent, oldOffset: 0, newOffset: 0, line: 1, column: 1 }];
          diffLevel = 'token';
        } else if (status === 'deleted') {
          changes = [{ removed: oldContent, added: '', oldOffset: 0, newOffset: 0, line: 1, column: 1 }];
          diffLevel = 'token';
        } else {
          if (hasLongLines) {
            changes = computeTokenChanges(oldContent, newContent, { tokenDiffContext: options.tokenDiffContext });
            diffLevel = 'token';
          } else {
            changes = computeLineChanges(oldContent, newContent);
            diffLevel = 'line';
          }
        }
        files.push({ path, status, isBinary: false, changes, diffLevel });
      }
    }

    // Name-only mode: just collect paths
    if (nameOnly) {
      continue;
    }

    // Binary files: header only
    if (isBinary) {
      outputParts.push(formatBinaryHeader(path, status, options));
      continue;
    }

    const useTokenDiff = diffMode === 'tokens' || (diffMode === 'auto' && hasLongLines);

    if (useTokenDiff) {
      const out = formatTokenDiffText(path, oldContent, newContent, status, options);
      if (out) outputParts.push(out);
    } else {
      // Standard unified diff — use already-decoded content directly
      const oldPath = status === 'added' ? '/dev/null' : `${srcPfx}${path}`;
      const newPath = status === 'deleted' ? '/dev/null' : `${dstPfx}${path}`;
      const patch = computeDiff(oldPath, newPath, oldContent, newContent, options);

      if (hasChanges(patch)) {
        outputParts.push(formatTextDiff(path, patch, status, options));
      } else if (status === 'added' || status === 'deleted') {
        outputParts.push(formatTextDiff(path, patch, status, options));
      }
    }
  }

  // Build final output
  let output;
  if (nameOnly) {
    output = formatNameOnly(changedPaths);
  } else {
    output = outputParts.join('\n');
  }

  /** @type {FormatResult & { files?: StructuredFileDiff[] }} */
  const result = {
    output,
    filesChanged: changedPaths.length,
    filesAdded,
    filesDeleted
  };

  if (structured) {
    result.files = files;
  }

  return result;
}

/**
 * Format a single file's diff.
 *
 * Useful for streaming output or processing files individually.
 * Supports both unified diff and token-diff modes via options.
 *
 * @param {string} path - File path
 * @param {Uint8Array | undefined} left - Old content (undefined if added)
 * @param {Uint8Array | undefined} right - New content (undefined if deleted)
 * @param {FormatOptions} [options] - Format options
 * @returns {string | null} Formatted diff, or null if unchanged
 */
export function formatFileDiff(path, left, right, options = {}) {
  const {
    text = false,
    diffMode = 'auto',
    longLineThreshold = 500,
    minifiedMinSize = 5000
  } = options;

  // Determine status
  /** @type {'modified' | 'added' | 'deleted'} */
  let status;

  if (left && right) {
    if (areIdentical(left, right)) {
      return null;
    }
    status = 'modified';
  } else if (right) {
    status = 'added';
  } else if (left) {
    status = 'deleted';
  } else {
    return null;
  }

  // Binary check
  const isBinary = !shouldPrintPatch(path, { text });

  if (isBinary) {
    return formatBinaryHeader(path, status, options);
  }

  // Decode content once
  const oldContent = left ? decodeBytes(left) : '';
  const newContent = right ? decodeBytes(right) : '';

  // Check if token-diff should be used
  const hasLongLines = status === 'modified' &&
    detectLongLines(oldContent, newContent, longLineThreshold, minifiedMinSize);
  const useTokenDiff = diffMode === 'tokens' || (diffMode === 'auto' && hasLongLines);

  if (useTokenDiff) {
    const out = formatTokenDiffText(path, oldContent, newContent, status, options);
    return out || null;
  }

  // Standard unified diff — use already-decoded content
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;
  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;
  const oldPath = status === 'added' ? '/dev/null' : `${srcPfx}${path}`;
  const newPath = status === 'deleted' ? '/dev/null' : `${dstPfx}${path}`;
  const patch = computeDiff(oldPath, newPath, oldContent, newContent, options);

  if (!hasChanges(patch)) {
    if (status === 'added' || status === 'deleted') {
      return formatTextDiff(path, patch, status, options);
    }
    return null;
  }

  return formatTextDiff(path, patch, status, options);
}
