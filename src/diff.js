/**
 * Diff computation layer for npm-diff-worker.
 *
 * Wraps jsdiff to compute unified diffs between file contents.
 * The Myers O(ND) algorithm is the standard for text diffing,
 * providing optimal diffs with minimal computational overhead.
 *
 * @module diff
 */

import { createTwoFilesPatch, diffLines, Diff } from 'diff';
import { DiffError } from './errors.js';

/**
 * Text decoder for converting Uint8Array to string.
 * Uses 'fatal: false' to handle malformed UTF-8 gracefully.
 * @type {TextDecoder}
 */
const decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Diff options that affect comparison behavior.
 * @typedef {Object} DiffOptions
 * @property {boolean} [ignoreAllSpace] - Ignore all whitespace changes (--diff-ignore-all-space).
 *   Note: jsdiff treats whitespace as equivalent for matching purposes, but output
 *   still shows actual content. For complete whitespace ignoring, post-processing
 *   or a different algorithm would be needed.
 * @property {boolean} [ignoreSpaceChange] - Ignore changes in whitespace amount (--diff-ignore-space-change).
 *   Note: Currently treated same as ignoreAllSpace due to jsdiff limitations.
 *   jsdiff's ignoreWhitespace collapses runs of whitespace for comparison.
 * @property {number} [context] - Number of context lines (default: 3)
 * @property {boolean} [text] - Treat binary files as text
 * @property {boolean} [nameOnly] - Only output file names, not diffs
 * @property {boolean} [noPrefix] - Remove a/ b/ prefixes
 * @property {string} [srcPrefix] - Source prefix (default: 'a/')
 * @property {string} [dstPrefix] - Destination prefix (default: 'b/')
 */

/**
 * Result of a single file diff.
 * @typedef {Object} FileDiff
 * @property {string} path - Relative file path
 * @property {'modified' | 'added' | 'deleted' | 'unchanged'} status - Change type
 * @property {boolean} isBinary - Whether the file is detected as binary
 * @property {string | null} patch - The unified diff patch, or null if unchanged/binary
 */

/**
 * Decode Uint8Array to string with graceful error handling.
 *
 * @param {Uint8Array} bytes - Bytes to decode
 * @returns {string} Decoded string
 */
export function decodeBytes(bytes) {
  return decoder.decode(bytes);
}

/**
 * Normalize line endings to LF.
 * Handles CRLF (Windows) and CR (old Mac) line endings.
 *
 * @param {string} text - Text to normalize
 * @returns {string} Text with LF line endings
 */
export function normalizeLineEndings(text) {
  if (!text.includes('\r')) return text;
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Check if two Uint8Arrays have identical content.
 * Fast O(n) comparison before expensive O(ND) diff.
 *
 * @param {Uint8Array} a - First byte array
 * @param {Uint8Array} b - Second byte array
 * @returns {boolean} True if contents are identical
 */
export function areIdentical(a, b) {
  if (a.length !== b.length) {
    return false;
  }

  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }

  return true;
}

/**
 * Compute a unified diff between two file contents.
 *
 * Uses jsdiff's createTwoFilesPatch for standard unified diff output.
 * Optimizes by skipping diff computation for identical files.
 *
 * @param {string} oldPath - Path for the old version (with prefix)
 * @param {string} newPath - Path for the new version (with prefix)
 * @param {string} oldContent - Old file content as string
 * @param {string} newContent - New file content as string
 * @param {DiffOptions} [options] - Diff options
 * @returns {string} Unified diff patch
 *
 * @example
 * ```js
 * const patch = computeDiff(
 *   'a/lib/index.js',
 *   'b/lib/index.js',
 *   'const x = 1;',
 *   'const x = 2;',
 *   { context: 3 }
 * );
 * ```
 */
export function computeDiff(oldPath, newPath, oldContent, newContent, options = {}) {
  const {
    context = 3,
    ignoreAllSpace = false,
    ignoreSpaceChange = false
  } = options;

  // Normalize line endings for consistent comparison
  const oldNormalized = normalizeLineEndings(oldContent);
  const newNormalized = normalizeLineEndings(newContent);

  // Build jsdiff options
  /** @type {Record<string, unknown>} */
  const jsdiffOptions = {
    context
  };

  // Handle whitespace options
  // jsdiff uses different comparator functions for whitespace handling
  if (ignoreAllSpace || ignoreSpaceChange) {
    jsdiffOptions.ignoreWhitespace = true;
  }

  try {
    const patch = createTwoFilesPatch(
      oldPath,
      newPath,
      oldNormalized,
      newNormalized,
      '', // oldHeader
      '', // newHeader
      jsdiffOptions
    );

    return patch;
  } catch (error) {
    throw DiffError.wrap('DIFF', error, `Failed to compute diff for ${oldPath}`);
  }
}

/**
 * Check if a diff patch indicates actual changes.
 *
 * jsdiff always produces output including headers, even for identical files.
 * This function checks if there are actual change hunks.
 *
 * @param {string} patch - Unified diff patch
 * @returns {boolean} True if the patch contains actual changes
 */
export function hasChanges(patch) {
  // Look for hunk headers (lines starting with @@)
  // If there are no hunks, the files are identical
  return patch.includes('\n@@ ');
}

/**
 * A single character-level change pair.
 * @typedef {Object} TokenChange
 * @property {string} removed - Text that was removed (empty string for pure additions)
 * @property {string} added - Text that was added (empty string for pure deletions)
 * @property {number} oldOffset - Character offset in the old (normalized) content where the change begins
 * @property {number} newOffset - Character offset in the new (normalized) content where the change begins
 * @property {number} line - 1-indexed line number in the old content where the change begins
 * @property {number} column - 1-indexed column number in the old content where the change begins
 * @property {string} [context] - Surrounding characters from old content (present when tokenDiffContext > 0)
 */

/**
 * Advance a line:column position through a text segment.
 * Uses native string ops (lastIndexOf/indexOf) instead of char-by-char scan.
 * @param {number} line - Current 1-indexed line
 * @param {number} col - Current 1-indexed column
 * @param {string} text - Text to advance through
 * @returns {{line: number, col: number}}
 */
function advancePos(line, col, text) {
  if (!text) return { line, col };
  const lastNl = text.lastIndexOf('\n');
  if (lastNl === -1) return { line, col: col + text.length };
  let nlCount = 0, pos = 0;
  while ((pos = text.indexOf('\n', pos)) !== -1) { nlCount++; pos++; }
  return { line: line + nlCount, col: text.length - lastNl };
}

/**
 * Regex that tokenizes source code into meaningful units.
 *
 * Quoted strings (double, single, backtick) are kept as single tokens
 * including their delimiters, so a diff of two minified JS files will
 * produce `removed='"../lib/trace/tracer"'` rather than `removed='.'`.
 *
 * Also handles: identifiers, hex/decimal numbers, whitespace runs,
 * and individual punctuation characters as fallback.
 *
 * Works well for JS, JSON, CSS, HTML, and other languages that use
 * backslash-escaping inside string literals.
 *
 * Known imprecision: JS regex literals containing quote characters
 * may be mis-tokenized. The consequence is suboptimal diff granularity,
 * not incorrect diffs.
 *
 * @type {RegExp}
 */
// Source-aware tokenizer for JS/minified code.
// Quoted strings are atomic tokens, but the negative lookahead (?![)\]][,;]) prevents
// false matches that span adjacent string arguments in minified webpack output
// (e.g. "),n=r(" ) and JSON array boundaries (e.g. "],"key":" ).
const TOKEN_RE = /"(?:(?![)\]][,;])[^"\\]|\\.)*"|'(?:(?![)\]][,;])[^'\\]|\\.)*'|`(?:(?![)\]][,;])[^`\\]|\\.)*`|[a-zA-Z_$][a-zA-Z0-9_$]*|0[xX][0-9a-fA-F]+|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|\s+|./gs;

/**
 * Threshold for splitting long quoted strings into sub-tokens.
 * Strings longer than this are split at comma/semicolon boundaries so the
 * diff engine can find small changes within large values (e.g. source map
 * VLQ mappings that are 100K+ chars).
 */
const LONG_STRING_THRESHOLD = 1000;

/**
 * Custom jsdiff Diff instance that tokenizes on source-code token boundaries.
 * @type {import('diff').Diff}
 */
const tokenDiff = new Diff();
tokenDiff.tokenize = function(value) {
  const tokens = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(value)) !== null) {
    const t = m[0];
    // Split long quoted strings at comma/semicolon boundaries so the diff
    // engine can compare individual segments (e.g. VLQ mappings in source maps).
    if (t.length > LONG_STRING_THRESHOLD && (t[0] === '"' || t[0] === "'" || t[0] === '`')) {
      const quote = t[0];
      tokens.push(quote);
      const inner = t.slice(1, -1);
      let start = 0;
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === ',' || ch === ';') {
          if (i > start) tokens.push(inner.slice(start, i));
          tokens.push(ch);
          start = i + 1;
        }
      }
      if (start < inner.length) tokens.push(inner.slice(start));
      tokens.push(quote);
    } else {
      tokens.push(t);
    }
  }
  return tokens;
};

/**
 * Diff two strings using source-code-aware tokenization.
 * Returns the same shape as jsdiff's diffChars/diffWords: an array of
 * {value, added?, removed?} segments, or undefined when a supplied edit or
 * time budget is exhausted before Myers converges.
 *
 * @param {string} oldStr
 * @param {string} newStr
 * @param {{maxEditLength?: number, timeout?: number}} [options]
 * @returns {Array<{value: string, added?: boolean, removed?: boolean}> | undefined}
 */
export function diffTokens(oldStr, newStr, options = {}) {
  return tokenDiff.diff(oldStr, newStr, options);
}

/**
 * Compute token-level changes between two strings.
 *
 * Uses source-code-aware tokenization that keeps quoted strings, identifiers,
 * and numbers as atomic units. This produces meaningful diff pairs like
 * `removed='"../lib/trace/tracer"'` instead of character-level fragments.
 *
 * Normalizes line endings, then collapses the raw change array into paired
 * {removed, added} objects suitable for structured analysis.
 *
 * Each change includes positional information (offset, line, column) relative to
 * the old content, and optionally surrounding context characters.
 *
 * @param {string} oldContent - Old content
 * @param {string} newContent - New content
 * @param {Object} [options] - Options
 * @param {number} [options.tokenDiffContext=0] - Characters of context to include around each change
 * @param {number} [options.maxEditLength] - Maximum Myers edit distance
 * @param {number} [options.timeoutMs] - Wall-clock timeout backstop in milliseconds
 * @returns {TokenChange[] | null} Change pairs, or null when the supplied budget is exhausted
 *
 * @example
 * ```js
 * const changes = computeTokenChanges('const x = 1;', 'const x = 2;');
 * // [{ removed: '1', added: '2', oldOffset: 10, newOffset: 10, line: 1, column: 11 }]
 * ```
 */
export function computeTokenChanges(oldContent, newContent, options = {}) {
  const oldNormalized = normalizeLineEndings(oldContent);
  const newNormalized = normalizeLineEndings(newContent);

  if (oldNormalized === newNormalized) {
    return [];
  }

  const rawChanges = diffTokens(oldNormalized, newNormalized, {
    maxEditLength: options.maxEditLength,
    timeout: options.timeoutMs
  });
  if (rawChanges === undefined) {
    return null;
  }
  const tokenDiffContext = options.tokenDiffContext ?? 0;

  /** @type {TokenChange[]} */
  const result = [];

  let oldOffset = 0, newOffset = 0;
  let oldLine = 1, oldCol = 1;
  let i = 0;

  while (i < rawChanges.length) {
    const seg = rawChanges[i];

    if (seg.removed) {
      /** @type {TokenChange} */
      const entry = {
        removed: seg.value, added: '',
        oldOffset, newOffset, line: oldLine, column: oldCol
      };
      if (tokenDiffContext > 0) {
        entry.context = oldNormalized.slice(
          Math.max(0, oldOffset - tokenDiffContext),
          oldOffset + seg.value.length + tokenDiffContext
        );
      }

      const advOld = advancePos(oldLine, oldCol, seg.value);
      oldOffset += seg.value.length;
      oldLine = advOld.line; oldCol = advOld.col;

      // Check if next segment is an addition (paired change)
      const next = rawChanges[i + 1];
      if (next && next.added) {
        entry.added = next.value;
        newOffset += next.value.length;
        i += 2;
      } else {
        i++;
      }
      result.push(entry);
    } else if (seg.added) {
      /** @type {TokenChange} */
      const entry = {
        removed: '', added: seg.value,
        oldOffset, newOffset, line: oldLine, column: oldCol
      };
      if (tokenDiffContext > 0) {
        entry.context = oldNormalized.slice(
          Math.max(0, oldOffset - tokenDiffContext),
          oldOffset + tokenDiffContext
        );
      }
      newOffset += seg.value.length;
      result.push(entry);
      i++;
    } else {
      // Unchanged - advance both positions
      const adv = advancePos(oldLine, oldCol, seg.value);
      oldOffset += seg.value.length; newOffset += seg.value.length;
      oldLine = adv.line; oldCol = adv.col;
      i++;
    }
  }

  return result;
}

/**
 * Paired line-level change.
 * @typedef {Object} LineChange
 * @property {string} removed - Group of removed lines (may be empty)
 * @property {string} added - Group of added lines (may be empty)
 * @property {number} oldLine - 1-indexed line number in the old content where the change begins
 * @property {number} newLine - 1-indexed line number in the new content where the change begins
 */

/**
 * Compute line-level changes between two content strings.
 *
 * Uses jsdiff's diffLines to find line-level differences. Collapses the raw
 * change array into paired {removed, added} objects, same shape as
 * computeTokenChanges but at line granularity.
 *
 * Each change includes line numbers in both old and new content.
 *
 * @param {string} oldContent - Old content
 * @param {string} newContent - New content
 * @returns {LineChange[]} Array of change pairs; empty if contents are identical
 */
export function computeLineChanges(oldContent, newContent) {
  const oldNormalized = normalizeLineEndings(oldContent);
  const newNormalized = normalizeLineEndings(newContent);

  if (oldNormalized === newNormalized) {
    return [];
  }

  const rawChanges = diffLines(oldNormalized, newNormalized);

  /** @type {LineChange[]} */
  const result = [];

  let oldLine = 1, newLine = 1;
  let i = 0;
  while (i < rawChanges.length) {
    const seg = rawChanges[i];

    if (seg.removed) {
      /** @type {LineChange} */
      const entry = { removed: seg.value, added: '', oldLine, newLine };

      oldLine += seg.count ?? 0;

      // Check if next segment is an addition (paired change)
      const next = rawChanges[i + 1];
      if (next && next.added) {
        entry.added = next.value;
        newLine += next.count ?? 0;
        i += 2;
      } else {
        i++;
      }
      result.push(entry);
    } else if (seg.added) {
      result.push({ removed: '', added: seg.value, oldLine, newLine });
      newLine += seg.count ?? 0;
      i++;
    } else {
      // Unchanged segment - advance both
      oldLine += seg.count ?? 0;
      newLine += seg.count ?? 0;
      i++;
    }
  }

  return result;
}

/**
 * Compute diffs between two file trees.
 *
 * Takes two Maps of path -> content and produces diffs for all
 * changed, added, and deleted files.
 *
 * @param {Map<string, Uint8Array>} leftTree - Old file tree
 * @param {Map<string, Uint8Array>} rightTree - New file tree
 * @param {DiffOptions} [options] - Diff options
 * @returns {FileDiff[]} Array of file diffs
 *
 * @example
 * ```js
 * const leftFiles = await extractTarball(leftStream);
 * const rightFiles = await extractTarball(rightStream);
 *
 * const diffs = computeTreeDiff(leftFiles, rightFiles);
 * for (const diff of diffs) {
 *   if (diff.status !== 'unchanged') {
 *     console.log(`${diff.status}: ${diff.path}`);
 *   }
 * }
 * ```
 */
export function computeTreeDiff(leftTree, rightTree, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;

  // Collect all unique paths
  const allPaths = new Set([...leftTree.keys(), ...rightTree.keys()]);

  // Sort paths for consistent output (matching npm diff behavior)
  const sortedPaths = [...allPaths].sort();

  /** @type {FileDiff[]} */
  const results = [];

  for (const path of sortedPaths) {
    const left = leftTree.get(path);
    const right = rightTree.get(path);

    // Determine prefixes
    const srcPfx = noPrefix ? '' : srcPrefix;
    const dstPfx = noPrefix ? '' : dstPrefix;

    if (left && right) {
      // File exists in both - check for modifications
      if (areIdentical(left, right)) {
        results.push({
          path,
          status: 'unchanged',
          isBinary: false,
          patch: null
        });
      } else {
        // Files differ - compute diff
        const oldContent = decodeBytes(left);
        const newContent = decodeBytes(right);

        const patch = computeDiff(
          `${srcPfx}${path}`,
          `${dstPfx}${path}`,
          oldContent,
          newContent,
          options
        );

        results.push({
          path,
          status: 'modified',
          isBinary: false,
          patch: hasChanges(patch) ? patch : null
        });
      }
    } else if (right) {
      // File only in right - added
      const newContent = decodeBytes(right);

      const patch = computeDiff(
        '/dev/null',
        `${dstPfx}${path}`,
        '',
        newContent,
        options
      );

      results.push({
        path,
        status: 'added',
        isBinary: false,
        patch
      });
    } else if (left) {
      // File only in left - deleted
      const oldContent = decodeBytes(left);

      const patch = computeDiff(
        `${srcPfx}${path}`,
        '/dev/null',
        oldContent,
        '',
        options
      );

      results.push({
        path,
        status: 'deleted',
        isBinary: false,
        patch
      });
    }
  }

  return results;
}

/**
 * Compute diff for a single file.
 *
 * Handles the three cases: modified, added, or deleted.
 * Returns a FileDiff object with the computed patch.
 *
 * @param {string} path - File path
 * @param {Uint8Array | undefined} left - Old content (undefined if added)
 * @param {Uint8Array | undefined} right - New content (undefined if deleted)
 * @param {DiffOptions} [options] - Diff options
 * @returns {FileDiff} Diff result for this file
 */
export function computeFileDiff(path, left, right, options = {}) {
  const {
    srcPrefix = 'a/',
    dstPrefix = 'b/',
    noPrefix = false
  } = options;

  const srcPfx = noPrefix ? '' : srcPrefix;
  const dstPfx = noPrefix ? '' : dstPrefix;

  if (left && right) {
    // Modified
    if (areIdentical(left, right)) {
      return {
        path,
        status: 'unchanged',
        isBinary: false,
        patch: null
      };
    }

    const oldContent = decodeBytes(left);
    const newContent = decodeBytes(right);
    const patch = computeDiff(
      `${srcPfx}${path}`,
      `${dstPfx}${path}`,
      oldContent,
      newContent,
      options
    );

    return {
      path,
      status: 'modified',
      isBinary: false,
      patch: hasChanges(patch) ? patch : null
    };
  }

  if (right) {
    // Added
    const newContent = decodeBytes(right);
    const patch = computeDiff(
      '/dev/null',
      `${dstPfx}${path}`,
      '',
      newContent,
      options
    );

    return {
      path,
      status: 'added',
      isBinary: false,
      patch
    };
  }

  if (left) {
    // Deleted
    const oldContent = decodeBytes(left);
    const patch = computeDiff(
      `${srcPfx}${path}`,
      '/dev/null',
      oldContent,
      '',
      options
    );

    return {
      path,
      status: 'deleted',
      isBinary: false,
      patch
    };
  }

  // Should never happen
  throw new DiffError('DIFF', `Invalid file diff state for ${path}`);
}
