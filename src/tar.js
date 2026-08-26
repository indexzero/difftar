/**
 * Tarball extraction layer for npm-diff-worker.
 *
 * Transforms tar streams into in-memory file maps using modern-tar.
 * Designed for edge runtimes with no filesystem access - all extraction
 * happens in memory via Map<string, Uint8Array>.
 *
 * Path traversal is not a security concern here because:
 * 1. We extract to an in-memory Map, not to disk
 * 2. Path traversal attacks require filesystem writes to exploit
 * 3. Sources are trusted: npm registry, authenticated registries, or caller data
 *
 * @module tar
 */

import { createTarDecoder } from 'modern-tar';
import { DiffError } from './errors.js';

/**
 * Entry types that represent files with content.
 * @type {Set<string>}
 */
const FILE_TYPES = new Set(['file']);

/**
 * Entry types that represent symlinks (which we error on).
 * npm strips symlinks on publish, so these are rare in registry tarballs.
 * @type {Set<string>}
 */
const SYMLINK_TYPES = new Set(['symlink', 'link']);

/**
 * Strip redundant leading `./` path segments.
 *
 * @param {string} path
 * @returns {string}
 */
function stripLeadingDotSlash(path) {
  return path.replace(/^(?:\.\/)+/, '');
}

/**
 * Find the single top-level directory shared by every file entry.
 *
 * npm normally uses `package/`, but older and non-standard tarballs may use
 * another directory name. Returning null keeps mixed layouts unchanged.
 *
 * @param {string[]} paths
 * @returns {string | null}
 */
function commonTopLevelDir(paths) {
  if (paths.length === 0) return null;

  let topDir = null;
  for (const rawPath of paths) {
    const path = stripLeadingDotSlash(rawPath);
    const slash = path.indexOf('/');
    if (slash === -1) return null;

    const head = path.slice(0, slash);
    if (topDir === null) {
      topDir = head;
    } else if (head !== topDir) {
      return null;
    }
  }

  return topDir;
}

/**
 * Normalize a tar entry path to its unpacked-package path.
 *
 * @param {string} path
 * @param {string | null} topDir
 * @returns {string}
 */
function stripTopLevelDir(path, topDir) {
  let normalized = stripLeadingDotSlash(path);
  if (topDir !== null && normalized.startsWith(`${topDir}/`)) {
    normalized = stripLeadingDotSlash(normalized.slice(topDir.length + 1));
  }
  return normalized;
}

/**
 * Result of tarball extraction - a map of file paths to their contents.
 * @typedef {Map<string, Uint8Array>} FileMap
 */

/**
 * Tar entry header from modern-tar.
 * @typedef {Object} TarHeader
 * @property {string} name - File path within the archive
 * @property {string} type - Entry type: 'file', 'directory', 'symlink', 'link', etc.
 * @property {number} size - File size in bytes
 * @property {number} [mode] - File mode (permissions)
 * @property {number} [mtime] - Modification time as Unix timestamp
 * @property {string} [linkname] - Target path for symlinks/links
 */

/**
 * Tar entry from modern-tar stream.
 * @typedef {Object} TarEntry
 * @property {TarHeader} header - Entry metadata
 * @property {ReadableStream<Uint8Array>} body - Entry content stream
 */

/**
 * Collect all bytes from a ReadableStream into a single Uint8Array.
 *
 * @param {ReadableStream<Uint8Array>} stream - Stream to collect
 * @returns {Promise<Uint8Array>} All bytes from the stream
 */
async function streamToBytes(stream) {
  const reader = stream.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let totalLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalLength += value.length;
    }
  } finally {
    reader.releaseLock();
  }

  // Fast path: single chunk
  if (chunks.length === 1) {
    return chunks[0];
  }

  // Concatenate chunks
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  return result;
}

/**
 * Extract files from a tar stream into an in-memory Map.
 *
 * Takes an uncompressed tar stream (use decompress() first for .tgz files)
 * and extracts all file entries into a Map keyed by path.
 *
 * Strips the common top-level directory so paths match the unpacked-package
 * view. Standard `package/` archives and non-standard layouts such as
 * `angular/` therefore normalize to the same paths.
 * Errors on symlinks since npm strips them on publish.
 *
 * @param {ReadableStream<Uint8Array>} stream - Uncompressed tar byte stream
 * @returns {Promise<FileMap>} Map of file paths to Uint8Array contents
 * @throws {DiffError} If a symlink is encountered or tar is malformed
 *
 * @example
 * ```js
 * import { fetchTarball } from './fetch.js';
 * import { decompress } from './decompress.js';
 * import { extractTarball } from './tar.js';
 *
 * const { stream } = await fetchTarball(config);
 * const tarStream = decompress(stream);
 * const files = await extractTarball(tarStream);
 *
 * // files is Map<string, Uint8Array>
 * for (const [path, content] of files) {
 *   console.log(path, content.length);
 * }
 * ```
 *
 * @example
 * ```js
 * // Standard npm layout:
 * // package/package.json -> package.json
 * // package/lib/index.js -> lib/index.js
 * // package/README.md    -> README.md
 *
 * // Non-standard top-level directory:
 * // angular/index.d.ts   -> index.d.ts
 * ```
 */
export async function extractTarball(stream) {
  if (!stream || typeof stream.pipeThrough !== 'function') {
    throw new DiffError(
      'TAR',
      'Invalid input: expected a ReadableStream'
    );
  }

  /** @type {Array<{path: string, content: Uint8Array}>} */
  const entries = [];

  try {
    // Create tar decoder transform stream
    const decoder = createTarDecoder();

    // Pipe through the decoder
    const entryStream = stream.pipeThrough(decoder);

    // Collect raw paths first so the common top-level directory can be
    // identified across the complete archive.
    // @ts-expect-error - ReadableStream is async iterable in modern runtimes
    for await (const entry of entryStream) {
      const { header, body } = /** @type {TarEntry} */ (entry);

      // Check for symlinks - error since npm strips these
      if (SYMLINK_TYPES.has(header.type)) {
        // Cancel the body stream before throwing
        await body.cancel();
        throw new DiffError(
          'TAR',
          `Symlinks are not supported: ${header.name} -> ${header.linkname || '(unknown)'}`
        );
      }

      // Only process regular files
      if (!FILE_TYPES.has(header.type)) {
        // Drain non-file entries (directories, etc.)
        await body.cancel();
        continue;
      }

      // Read file content
      const content = await streamToBytes(body);
      entries.push({ path: header.name, content });
    }
  } catch (error) {
    // If it's already a DiffError, re-throw
    if (error instanceof DiffError) {
      throw error;
    }

    // Wrap tar parsing errors
    throw DiffError.wrap('TAR', error, 'Failed to parse tarball');
  }

  /** @type {FileMap} */
  const files = new Map();
  const topDir = commonTopLevelDir(entries.map(entry => entry.path));
  for (const { path, content } of entries) {
    const normalized = stripTopLevelDir(path, topDir);
    if (normalized) files.set(normalized, content);
  }

  return files;
}

/**
 * Extract files from a tarball with options.
 *
 * Extended version of extractTarball that accepts options for
 * filtering and transforming entries during extraction.
 *
 * @param {ReadableStream<Uint8Array>} stream - Uncompressed tar byte stream
 * @param {Object} [options] - Extraction options
 * @param {boolean} [options.stripPackagePrefix=true] - Strip the common top-level directory
 * @param {(path: string, header: TarHeader) => boolean} [options.filter] - Filter function
 * @returns {Promise<FileMap>} Map of file paths to Uint8Array contents
 * @throws {DiffError} If a symlink is encountered or tar is malformed
 *
 * @example
 * ```js
 * // Only extract JavaScript files
 * const files = await extractTarballWithOptions(stream, {
 *   filter: (path) => path.endsWith('.js')
 * });
 * ```
 */
export async function extractTarballWithOptions(stream, options = {}) {
  const {
    stripPackagePrefix = true,
    filter
  } = options;

  if (!stream || typeof stream.pipeThrough !== 'function') {
    throw new DiffError(
      'TAR',
      'Invalid input: expected a ReadableStream'
    );
  }

  /** @type {Array<{path: string, header: TarHeader, content: Uint8Array}>} */
  const entries = [];

  try {
    const decoder = createTarDecoder();
    const entryStream = stream.pipeThrough(decoder);

    // @ts-expect-error - ReadableStream is async iterable in modern runtimes
    for await (const entry of entryStream) {
      const { header, body } = /** @type {TarEntry} */ (entry);

      // Check for symlinks
      if (SYMLINK_TYPES.has(header.type)) {
        await body.cancel();
        throw new DiffError(
          'TAR',
          `Symlinks are not supported: ${header.name} -> ${header.linkname || '(unknown)'}`
        );
      }

      // Only process regular files
      if (!FILE_TYPES.has(header.type)) {
        await body.cancel();
        continue;
      }

      const content = await streamToBytes(body);
      entries.push({ path: header.name, header, content });
    }
  } catch (error) {
    if (error instanceof DiffError) {
      throw error;
    }
    throw DiffError.wrap('TAR', error, 'Failed to parse tarball');
  }

  /** @type {FileMap} */
  const files = new Map();
  const topDir = stripPackagePrefix
    ? commonTopLevelDir(entries.map(entry => entry.path))
    : null;

  for (const { path, header, content } of entries) {
    const normalized = stripPackagePrefix
      ? stripTopLevelDir(path, topDir)
      : path;
    if (!normalized) continue;
    if (filter && !filter(normalized, header)) continue;
    files.set(normalized, content);
  }

  return files;
}
