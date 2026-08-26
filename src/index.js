/**
 * RAWR! I'm Difftar!
 *
 * The giant green tarball-diffing monster that stomps through your npm packages!
 * Fear my unified diffs! I will compare your tarballs and ROAR the differences!
 *
 * WinterTC-compatible, edge-ready, and hungry for tarballs. Difftar runs on
 * Cloudflare Workers, Deno Deploy, Node.js 18+, Bun, and Google Cloud Run.
 *
 * Architecture: CHOMP (Fetch) -> CRUNCH (Decompress) -> TEAR (Untar) -> STOMP (Diff) -> ROAR (Format)
 *
 * @module difftar
 *
 * @example
 * ```js
 * import { diff } from 'difftar';
 *
 * // Let Difftar loose on your tarballs!
 * const patch = await diff(
 *   { transport: 'url', source: 'https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz' },
 *   { transport: 'url', source: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz' },
 *   { context: 3 }
 * );
 *
 * console.log(patch); // RAWR! Here are your differences!
 * ```
 */

import { fetchTarball, MAX_TARBALL_SIZE } from './fetch.js';
import { decompress } from './decompress.js';
import { extractTarball } from './tar.js';
import { formatDiff } from './format.js';
import { DiffError, isDiffError, assertDiff, sanitizeCredentials } from './errors.js';
import { isBinaryPath, shouldPrintPatch, getBinaryExtensions } from './binary.js';
import { computeTokenChanges, computeLineChanges, computeDiff, computeTreeDiff, computeFileDiff, decodeBytes, diffTokens } from './diff.js';

/**
 * Source configuration for fetching a tarball.
 * @typedef {import('./fetch.js').SourceConfig} SourceConfig
 */

/**
 * Diff options for controlling comparison and output.
 * @typedef {Object} DiffOptions
 * @property {boolean} [nameOnly] - Only output file names (--diff-name-only)
 * @property {boolean} [ignoreAllSpace] - Ignore all whitespace changes (--diff-ignore-all-space)
 * @property {boolean} [ignoreSpaceChange] - Ignore changes in whitespace amount (--diff-ignore-space-change)
 * @property {number} [context] - Number of context lines (--diff-unified, default: 3)
 * @property {boolean} [noPrefix] - Remove a/ b/ prefixes (--diff-no-prefix)
 * @property {string} [srcPrefix] - Source prefix (--diff-src-prefix, default: 'a/')
 * @property {string} [dstPrefix] - Destination prefix (--diff-dst-prefix, default: 'b/')
 * @property {boolean} [text] - Treat all files as text (--diff-text)
 * @property {boolean} [structured] - Include structured per-file change data in result
 * @property {'lines'|'tokens'|'auto'} [diffMode] - Diff output mode: 'lines' (standard unified), 'tokens' (force token-diff on all files), 'auto' (default — token-diff for minified files, unified for normal files)
 * @property {number} [tokenDiffContext] - Characters of context around each change in token-diff mode and structured char-level changes (default: 40)
 * @property {number} [maxTarballSize] - Maximum tarball size in bytes (default: 20MB)
 * @property {number} [longLineThreshold] - Max line length (chars) before switching to token-diff in auto mode (default: 500)
 * @property {number} [minifiedMinSize] - Min file size (bytes) for the long-line heuristic to apply (default: 5000)
 * @property {boolean} [normalizeGzip] - Compare single-file `*.gz` assets by their decompressed contents (default: false)
 * @property {boolean} [skipOutput] - Skip formatted output while retaining statistics and structured data (default: false)
 * @property {boolean} [dropContent] - Omit decoded content from structured entries (default: false)
 * @property {number} [perSpecSoftBudgetMs] - Soft wall-clock budget for token-diff dispatch across the comparison (default: Infinity)
 * @property {number} [perFileSizePerMs] - Estimated token-diff throughput for soft-budget preflight, in bytes per millisecond (default: 100)
 * @property {number} [tokenDiffMaxSize] - Maximum side size eligible for token diff (default: 2,000,000)
 * @property {number} [tokenDiffMaxSizeDelta] - Maximum relative size delta eligible for token diff (default: 0.2)
 * @property {number} [tokenDiffMaxEditLength] - Maximum Myers edit distance for token diff (default: 10,000)
 * @property {number} [tokenDiffTimeoutMs] - Per-file token-diff timeout backstop (default: 30,000)
 */

/**
 * Result of a diff operation.
 * @typedef {Object} DiffResult
 * @property {string} output - The formatted diff output
 * @property {number} filesChanged - Number of files with changes
 * @property {number} filesAdded - Number of files added
 * @property {number} filesDeleted - Number of files deleted
 * @property {import('./format.js').StructuredFileDiff[]} [files] - Per-file data when structured output is enabled
 * @property {import('./format.js').RenamePair[]} [renames] - Byte-identical content moves when structured output is enabled
 */

/**
 * Acquire and extract a tarball from a source configuration.
 *
 * Composes the Fetch -> Decompress -> Untar pipeline.
 *
 * @param {SourceConfig} config - Source configuration
 * @returns {Promise<Map<string, Uint8Array>>} Extracted file tree
 * @throws {DiffError} On any pipeline failure
 */
async function acquireFiles(config) {
  // Fetch tarball
  const { stream } = await fetchTarball(config);

  // Decompress gzip
  const tarStream = decompress(stream);

  // Extract tar to file map
  const files = await extractTarball(tarStream);

  return files;
}

/**
 * Decompress a gzip buffer with the web-standard Compression Streams API.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
async function gunzipBytes(bytes) {
  const stream = new Blob([new Uint8Array(bytes).buffer])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Replace single-file gzip assets with their represented contents.
 *
 * The entry is re-keyed without its `.gz` suffix so extension-aware diff
 * consumers can inspect the decompressed data. Tar archives and collisions
 * keep their original paths, and invalid gzip data remains untouched.
 *
 * @param {Map<string, Uint8Array>} files
 * @returns {Promise<void>}
 */
async function normalizeGzipEntries(files) {
  /** @type {Array<{oldPath: string, newPath: string, bytes: Uint8Array}>} */
  const rewrites = [];

  for (const [path, bytes] of files) {
    const lowerPath = path.toLowerCase();
    if (!lowerPath.endsWith('.gz') || lowerPath.endsWith('.tar.gz')) continue;
    if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) continue;

    try {
      const decompressed = await gunzipBytes(bytes);
      if (
        decompressed.length >= 262 &&
        decompressed[257] === 0x75 &&
        decompressed[258] === 0x73 &&
        decompressed[259] === 0x74 &&
        decompressed[260] === 0x61 &&
        decompressed[261] === 0x72
      ) {
        continue;
      }

      const innerPath = path.slice(0, -'.gz'.length);
      rewrites.push({
        oldPath: path,
        newPath: files.has(innerPath) ? path : innerPath,
        bytes: decompressed
      });
    } catch {
      // Invalid or unsupported gzip data keeps its original bytes and path.
    }
  }

  for (const { oldPath, newPath, bytes } of rewrites) {
    if (oldPath !== newPath) files.delete(oldPath);
    files.set(newPath, bytes);
  }
}

/**
 * Compute a unified diff between two npm package tarballs.
 *
 * This is the main entry point for npm-diff-worker. It fetches both
 * tarballs, extracts them to in-memory file trees, computes the diff,
 * and returns formatted output.
 *
 * @param {SourceConfig} left - Left (old) package source configuration
 * @param {SourceConfig} right - Right (new) package source configuration
 * @param {DiffOptions} [options] - Diff options
 * @returns {Promise<string>} Unified diff output
 * @throws {DiffError} On any operation failure
 *
 * @example
 * ```js
 * // Compare two versions from the public registry
 * const patch = await diff(
 *   { transport: 'url', source: 'https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz' },
 *   { transport: 'url', source: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz' }
 * );
 * ```
 *
 * @example
 * ```js
 * // Compare with authentication
 * const patch = await diff(
 *   {
 *     transport: 'url',
 *     source: 'https://npm.pkg.github.com/@org/pkg/-/pkg-1.0.0.tgz',
 *     auth: 'bearer',
 *     credential: process.env.GITHUB_TOKEN
 *   },
 *   {
 *     transport: 'url',
 *     source: 'https://npm.pkg.github.com/@org/pkg/-/pkg-2.0.0.tgz',
 *     auth: 'bearer',
 *     credential: process.env.GITHUB_TOKEN
 *   },
 *   { context: 5, ignoreAllSpace: true }
 * );
 * ```
 *
 * @example
 * ```js
 * // Name-only mode
 * const changedFiles = await diff(left, right, { nameOnly: true });
 * // Returns: "lib/index.js\npackage.json\n"
 * ```
 */
export async function diff(left, right, options = {}) {
  assertDiff(
    left && typeof left === 'object',
    'FETCH',
    'Left source configuration is required'
  );

  assertDiff(
    right && typeof right === 'object',
    'FETCH',
    'Right source configuration is required'
  );

  // Thread maxTarballSize from options to source configs
  if (options.maxTarballSize !== undefined) {
    left = { ...left, maxSize: options.maxTarballSize };
    right = { ...right, maxSize: options.maxTarballSize };
  }

  // Fetch and extract both tarballs in parallel
  const [leftFiles, rightFiles] = await Promise.all([
    acquireFiles(left),
    acquireFiles(right)
  ]);

  if (options.normalizeGzip) {
    await Promise.all([
      normalizeGzipEntries(leftFiles),
      normalizeGzipEntries(rightFiles)
    ]);
  }

  // Compute and format diff
  const result = formatDiff(leftFiles, rightFiles, options);

  return result.output;
}

/**
 * Compute a diff with full result metadata.
 *
 * Like diff(), but returns additional information about the changes.
 *
 * @param {SourceConfig} left - Left (old) package source configuration
 * @param {SourceConfig} right - Right (new) package source configuration
 * @param {DiffOptions} [options] - Diff options
 * @returns {Promise<DiffResult>} Diff output with statistics
 * @throws {DiffError} On any operation failure
 *
 * @example
 * ```js
 * const result = await diffWithStats(left, right);
 * console.log(`${result.filesChanged} files changed`);
 * console.log(`${result.filesAdded} files added`);
 * console.log(`${result.filesDeleted} files deleted`);
 * console.log(result.output);
 * ```
 */
export async function diffWithStats(left, right, options = {}) {
  assertDiff(
    left && typeof left === 'object',
    'FETCH',
    'Left source configuration is required'
  );

  assertDiff(
    right && typeof right === 'object',
    'FETCH',
    'Right source configuration is required'
  );

  // Thread maxTarballSize from options to source configs
  if (options.maxTarballSize !== undefined) {
    left = { ...left, maxSize: options.maxTarballSize };
    right = { ...right, maxSize: options.maxTarballSize };
  }

  // Fetch and extract both tarballs in parallel
  const [leftFiles, rightFiles] = await Promise.all([
    acquireFiles(left),
    acquireFiles(right)
  ]);

  if (options.normalizeGzip) {
    await Promise.all([
      normalizeGzipEntries(leftFiles),
      normalizeGzipEntries(rightFiles)
    ]);
  }

  // Compute and format diff
  return formatDiff(leftFiles, rightFiles, options);
}

/**
 * Extract file tree from a tarball source.
 *
 * Useful for inspecting package contents without computing a diff.
 *
 * @param {SourceConfig} config - Source configuration
 * @returns {Promise<Map<string, Uint8Array>>} Extracted file tree
 * @throws {DiffError} On any operation failure
 *
 * @example
 * ```js
 * const files = await extractPackage({
 *   transport: 'url',
 *   source: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz'
 * });
 *
 * for (const [path, content] of files) {
 *   console.log(`${path}: ${content.length} bytes`);
 * }
 * ```
 */
export async function extractPackage(config) {
  return acquireFiles(config);
}

// Re-export error handling utilities
export {
  DiffError,
  isDiffError,
  assertDiff,
  sanitizeCredentials
};

// Re-export binary detection utilities
export {
  isBinaryPath,
  shouldPrintPatch,
  getBinaryExtensions
};

// Re-export diff utilities for advanced usage
// @deprecated Import from 'difftar/advanced' instead — these re-exports
// will be removed in the next major version.
export {
  computeTokenChanges,
  computeLineChanges,
  computeDiff,
  computeTreeDiff,
  computeFileDiff,
  decodeBytes,
  diffTokens
};

// Re-export size limit constant
export { MAX_TARBALL_SIZE };
