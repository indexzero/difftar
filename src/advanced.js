/**
 * Advanced / internal utilities for difftar.
 *
 * These are lower-level building blocks used internally by `diff()` and
 * `diffWithStats()`. They are stable enough to use directly, but carry
 * a narrower compatibility promise than the main entry point.
 *
 * @module difftar/advanced
 */

export {
  computeTokenChanges,
  computeLineChanges,
  computeDiff,
  computeTreeDiff,
  computeFileDiff,
  decodeBytes,
  diffTokens,
  normalizeLineEndings,
  areIdentical,
  hasChanges
} from './diff.js';

export {
  formatDiff,
  formatFileDiff,
  formatBinaryHeader,
  formatTextDiff,
  formatNameOnly
} from './format.js';

export {
  isBinaryPath,
  shouldPrintPatch,
  getBinaryExtensions
} from './binary.js';
