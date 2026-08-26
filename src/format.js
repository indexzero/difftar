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
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/**
 * Compute a portable SHA-256 digest for a byte buffer.
 *
 * @param {Uint8Array | undefined} bytes
 * @returns {string | null}
 */
function sha256Hex(bytes) {
  return bytes ? bytesToHex(sha256(bytes)) : null;
}

/**
 * Return a byte buffer's length, or null when that side is absent.
 *
 * @param {Uint8Array | undefined} bytes
 * @returns {number | null}
 */
function byteLength(bytes) {
  return bytes ? bytes.length : null;
}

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
 * @property {boolean} [skipOutput] - Skip formatted output while retaining statistics and structured data (default: false)
 * @property {boolean} [dropContent] - Omit decoded old/new content from structured entries (default: false)
 * @property {number} [perSpecSoftBudgetMs] - Soft wall-clock budget for token-diff dispatch across the complete comparison (default: Infinity)
 * @property {number} [perFileSizePerMs] - Estimated token-diff throughput used by the soft-budget preflight, in bytes per millisecond (default: 100)
 * @property {number} [tokenDiffMaxSize] - Maximum side size eligible for token diff (default: 2,000,000)
 * @property {number} [tokenDiffMaxSizeDelta] - Maximum relative size delta eligible for token diff (default: 0.2)
 * @property {number} [tokenDiffMaxEditLength] - Maximum Myers edit distance for token diff (default: 10,000)
 * @property {number} [tokenDiffTimeoutMs] - Per-file token-diff timeout backstop (default: 30,000)
 */

/**
 * Result of formatting a complete diff.
 * @typedef {Object} FormatResult
 * @property {string} output - The formatted diff output
 * @property {number} filesChanged - Number of files with changes
 * @property {number} filesAdded - Number of files added
 * @property {number} filesDeleted - Number of files deleted
 * @property {StructuredFileDiff[]} [files] - Per-file data in structured mode
 * @property {RenamePair[]} [renames] - Byte-identical content moves detected in structured mode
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
 * Byte-identical content moved between paths.
 *
 * @typedef {Object} RenamePair
 * @property {string} oldPath
 * @property {string} newPath
 * @property {string} hash
 * @property {number} byteLength
 */

/**
 * Structured per-file diff with change pairs.
 * @typedef {Object} StructuredFileDiff
 * @property {string} path
 * @property {'modified'|'added'|'deleted'|'unchanged'} status
 * @property {boolean} isBinary
 * @property {Array<import('./diff.js').TokenChange | import('./diff.js').LineChange>} changes
 * @property {'line'|'token'|'truncated'|'rename'} [diffLevel]
 * @property {'size-limit'|'size-delta'|'edit-budget'} [truncatedReason]
 * @property {RenamePair} [renamedFrom]
 * @property {RenamePair} [renamedTo]
 * @property {string} [oldContent]
 * @property {string} [newContent]
 * @property {string | null} oldHash
 * @property {string | null} newHash
 * @property {number | null} oldByteLength
 * @property {number | null} newByteLength
 * @property {number} elapsedMs
 * @property {boolean} [timeoutEvent]
 * @property {boolean} [isOpaque]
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
    tokenDiffContext = 40,
    tokenDiffMaxEditLength = 10_000,
    tokenDiffTimeoutMs = 30_000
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

  const rawChanges = diffTokens(oldNormalized, newNormalized, {
    maxEditLength: tokenDiffMaxEditLength,
    timeout: tokenDiffTimeoutMs
  });
  if (rawChanges === undefined) {
    return formatTruncatedHeader(
      path,
      status,
      oldContent.length,
      newContent.length,
      'edit-budget',
      options
    );
  }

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
 * Format a marker for a token diff that was intentionally skipped.
 *
 * @param {string} path
 * @param {'added'|'deleted'|'modified'} status
 * @param {number} oldSize
 * @param {number} newSize
 * @param {'size-limit'|'size-delta'|'edit-budget'|'time-budget'} reason
 * @param {FormatOptions} [options]
 * @returns {string}
 */
function formatTruncatedHeader(path, status, oldSize, newSize, reason, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;
  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;
  const reasonText = {
    'size-limit': 'file size limit exceeded',
    'size-delta': 'file size delta exceeded',
    'edit-budget': 'edit budget exhausted',
    'time-budget': 'comparison time budget exhausted'
  }[reason];

  return [
    ...buildDiffHeader(path, status, srcPfx, dstPfx),
    `Diff truncated (${reasonText}; ${oldSize} -> ${newSize} bytes)`,
    ''
  ].join('\n');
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
 * Decide whether token diff should be skipped based on file shape.
 *
 * @param {string} oldContent
 * @param {string} newContent
 * @param {number} minifiedMinSize
 * @param {number} tokenDiffMaxSize
 * @param {number} tokenDiffMaxSizeDelta
 * @returns {'size-limit'|'size-delta'|null}
 */
function tokenDiffSizeGuard(
  oldContent,
  newContent,
  minifiedMinSize,
  tokenDiffMaxSize,
  tokenDiffMaxSizeDelta
) {
  const maxSize = Math.max(oldContent.length, newContent.length);
  if (maxSize > tokenDiffMaxSize) return 'size-limit';

  const relativeDelta = maxSize === 0
    ? 0
    : Math.abs(oldContent.length - newContent.length) / maxSize;
  if (
    oldContent.length >= minifiedMinSize &&
    newContent.length >= minifiedMinSize &&
    relativeDelta > tokenDiffMaxSizeDelta
  ) {
    return 'size-delta';
  }

  return null;
}

/**
 * Check whether a token diff is unlikely to finish inside the remaining
 * whole-comparison budget.
 *
 * @param {number} deadline
 * @param {number} contentSize
 * @param {number} bytesPerMs
 * @returns {boolean}
 */
function tokenDiffExceedsTimeBudget(deadline, contentSize, bytesPerMs) {
  const remainingMs = deadline - performance.now();
  const estimatedMs = bytesPerMs > 0 ? contentSize / bytesPerMs : 0;
  return remainingMs <= 0 || remainingMs < estimatedMs;
}

/**
 * Pair byte-identical content that moved between paths.
 *
 * @param {Map<string, Uint8Array>} leftTree
 * @param {Map<string, Uint8Array>} rightTree
 * @returns {{
 *   renames: RenamePair[],
 *   renamedFromByPath: Map<string, RenamePair>,
 *   renamedToByPath: Map<string, RenamePair>,
 *   leftHashByPath: Map<string, string>,
 *   rightHashByPath: Map<string, string>
 * }}
 */
function pairRenames(leftTree, rightTree) {
  /** @type {Map<string, string>} */
  const leftHashByPath = new Map();
  /** @type {Map<string, string>} */
  const rightHashByPath = new Map();
  /** @type {Map<string, string[]>} */
  const leftPathsByHash = new Map();
  /** @type {Map<string, string[]>} */
  const rightPathsByHash = new Map();

  for (const [path, bytes] of leftTree) {
    const hash = bytesToHex(sha256(bytes));
    leftHashByPath.set(path, hash);
    const paths = leftPathsByHash.get(hash) ?? [];
    paths.push(path);
    leftPathsByHash.set(hash, paths);
  }
  for (const [path, bytes] of rightTree) {
    const hash = bytesToHex(sha256(bytes));
    rightHashByPath.set(path, hash);
    const paths = rightPathsByHash.get(hash) ?? [];
    paths.push(path);
    rightPathsByHash.set(hash, paths);
  }

  /** @type {RenamePair[]} */
  const renames = [];
  /** @type {Map<string, RenamePair>} */
  const renamedFromByPath = new Map();
  /** @type {Map<string, RenamePair>} */
  const renamedToByPath = new Map();
  const consumedLeft = new Set();
  const consumedRight = new Set();

  const sharedHashes = [...leftPathsByHash.keys()]
    .filter(hash => rightPathsByHash.has(hash))
    .sort();

  for (const hash of sharedHashes) {
    const leftPaths = leftPathsByHash.get(hash) ?? [];
    const rightPaths = rightPathsByHash.get(hash) ?? [];
    const leftCandidates = leftPaths
      .filter(path => !consumedLeft.has(path) && rightHashByPath.get(path) !== hash)
      .sort();
    const rightCandidates = rightPaths
      .filter(path => !consumedRight.has(path) && leftHashByPath.get(path) !== hash)
      .sort();

    const pairCount = Math.min(leftCandidates.length, rightCandidates.length);
    for (let index = 0; index < pairCount; index++) {
      const oldPath = leftCandidates[index];
      const newPath = rightCandidates[index];
      const pair = {
        oldPath,
        newPath,
        hash,
        byteLength: leftTree.get(oldPath)?.length ?? 0
      };
      renames.push(pair);
      renamedFromByPath.set(newPath, pair);
      renamedToByPath.set(oldPath, pair);
      consumedLeft.add(oldPath);
      consumedRight.add(newPath);
    }
  }

  return {
    renames,
    renamedFromByPath,
    renamedToByPath,
    leftHashByPath,
    rightHashByPath
  };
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
    noPrefix = false,
    skipOutput = false,
    dropContent = false,
    perSpecSoftBudgetMs = Number.POSITIVE_INFINITY,
    perFileSizePerMs = 100,
    tokenDiffMaxSize = 2_000_000,
    tokenDiffMaxSizeDelta = 0.2,
    tokenDiffMaxEditLength = 10_000,
    tokenDiffTimeoutMs = 30_000
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;
  const loopStart = performance.now();
  const softDeadline = Number.isFinite(perSpecSoftBudgetMs)
    ? loopStart + perSpecSoftBudgetMs
    : Number.POSITIVE_INFINITY;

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

  const renameInfo = structured ? pairRenames(leftTree, rightTree) : null;

  for (const path of sortedPaths) {
    const perFileStart = performance.now();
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
          const hash = renameInfo?.leftHashByPath.get(path) ?? sha256Hex(left);
          files.push({
            path,
            status: 'unchanged',
            isBinary,
            changes: [],
            oldHash: hash,
            newHash: hash,
            oldByteLength: left.length,
            newByteLength: right.length,
            elapsedMs: performance.now() - perFileStart
          });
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
    const useTokenDiff = diffMode === 'tokens' || (diffMode === 'auto' && hasLongLines);

    let tokenDiffTimedOut = false;

    // Build structured entry if requested.
    if (structured) {
      const oldHash = left
        ? renameInfo?.leftHashByPath.get(path) ?? sha256Hex(left)
        : null;
      const newHash = right
        ? renameInfo?.rightHashByPath.get(path) ?? sha256Hex(right)
        : null;
      const oldByteLength = byteLength(left);
      const newByteLength = byteLength(right);
      const renamedFrom = renameInfo?.renamedFromByPath.get(path);
      const renamedTo = renameInfo?.renamedToByPath.get(path);

      if (isBinary) {
        /** @type {StructuredFileDiff} */
        const entry = {
          path,
          status,
          isBinary: true,
          changes: [],
          oldHash,
          newHash,
          oldByteLength,
          newByteLength,
          elapsedMs: 0
        };
        if (renamedFrom) {
          entry.renamedFrom = renamedFrom;
          entry.diffLevel = 'rename';
        }
        if (renamedTo) {
          entry.renamedTo = renamedTo;
          entry.diffLevel = 'rename';
        }
        entry.elapsedMs = performance.now() - perFileStart;
        files.push(entry);
      } else {
        /** @type {Array<import('./diff.js').TokenChange | import('./diff.js').LineChange>} */
        let changes = [];
        /** @type {'line'|'token'|'truncated'|'rename'} */
        let diffLevel = 'token';
        /** @type {'size-limit'|'size-delta'|'edit-budget'|undefined} */
        let truncatedReason;

        if (renamedFrom || renamedTo) {
          diffLevel = 'rename';
        } else if (status === 'added' || status === 'deleted') {
          // One-sided content stays available on oldContent/newContent unless
          // dropContent is requested. Avoid duplicating it in changes[].
          diffLevel = 'token';
        } else if (useTokenDiff) {
          const sizeGuard = tokenDiffSizeGuard(
            oldContent,
            newContent,
            minifiedMinSize,
            tokenDiffMaxSize,
            tokenDiffMaxSizeDelta
          );
          const contentSize = Math.max(oldContent.length, newContent.length);

          if (sizeGuard) {
            diffLevel = 'truncated';
            truncatedReason = sizeGuard;
          } else if (
            tokenDiffExceedsTimeBudget(
              softDeadline,
              contentSize,
              perFileSizePerMs
            )
          ) {
            tokenDiffTimedOut = true;
          } else {
            const tokenChanges = computeTokenChanges(oldContent, newContent, {
              tokenDiffContext: options.tokenDiffContext,
              maxEditLength: tokenDiffMaxEditLength,
              timeoutMs: tokenDiffTimeoutMs
            });
            if (tokenChanges === null) {
              diffLevel = 'truncated';
              truncatedReason = 'edit-budget';
            } else {
              changes = tokenChanges;
            }
          }
        } else {
          changes = computeLineChanges(oldContent, newContent);
          diffLevel = 'line';
        }

        /** @type {StructuredFileDiff} */
        const entry = {
          path,
          status,
          isBinary: false,
          changes,
          diffLevel,
          oldHash,
          newHash,
          oldByteLength,
          newByteLength,
          elapsedMs: 0
        };
        if (!dropContent) {
          entry.oldContent = oldContent;
          entry.newContent = newContent;
        }
        if (truncatedReason) entry.truncatedReason = truncatedReason;
        if (renamedFrom) entry.renamedFrom = renamedFrom;
        if (renamedTo) entry.renamedTo = renamedTo;
        if (
          (status === 'added' || status === 'deleted') &&
          !renamedFrom &&
          !renamedTo
        ) {
          entry.isOpaque = true;
        }
        if (tokenDiffTimedOut) entry.timeoutEvent = true;
        entry.elapsedMs = performance.now() - perFileStart;
        files.push(entry);
      }
    }

    // Name-only mode: just collect paths
    if (nameOnly) {
      continue;
    }

    if (skipOutput) {
      continue;
    }

    // Binary files: header only
    if (isBinary) {
      outputParts.push(formatBinaryHeader(path, status, options));
      continue;
    }

    if (useTokenDiff) {
      const sizeGuard = tokenDiffSizeGuard(
        oldContent,
        newContent,
        minifiedMinSize,
        tokenDiffMaxSize,
        tokenDiffMaxSizeDelta
      );
      const contentSize = Math.max(oldContent.length, newContent.length);

      if (sizeGuard) {
        outputParts.push(
          formatTruncatedHeader(
            path,
            status,
            oldContent.length,
            newContent.length,
            sizeGuard,
            options
          )
        );
      } else if (
        tokenDiffTimedOut ||
        tokenDiffExceedsTimeBudget(
          softDeadline,
          contentSize,
          perFileSizePerMs
        )
      ) {
        outputParts.push(
          formatTruncatedHeader(
            path,
            status,
            oldContent.length,
            newContent.length,
            'time-budget',
            options
          )
        );
      } else {
        const out = formatTokenDiffText(path, oldContent, newContent, status, {
          ...options,
          tokenDiffMaxEditLength,
          tokenDiffTimeoutMs
        });
        if (out) outputParts.push(out);
      }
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
  } else if (skipOutput) {
    output = '';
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
    if (renameInfo) result.renames = renameInfo.renames;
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
    minifiedMinSize = 5000,
    tokenDiffMaxSize = 2_000_000,
    tokenDiffMaxSizeDelta = 0.2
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
    const sizeGuard = tokenDiffSizeGuard(
      oldContent,
      newContent,
      minifiedMinSize,
      tokenDiffMaxSize,
      tokenDiffMaxSizeDelta
    );
    if (sizeGuard) {
      return formatTruncatedHeader(
        path,
        status,
        oldContent.length,
        newContent.length,
        sizeGuard,
        options
      );
    }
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
