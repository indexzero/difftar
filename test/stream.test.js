/**
 * Tests for streaming APIs: formatDiffStream, diffStream, diffToStream
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { gzipSync } from 'node:zlib';
import { packTar } from 'modern-tar';
import { formatDiffStream } from '../src/format.js';
import {
  diff,
  diffWithStats,
  diffStream,
  diffToStream,
  formatDiffStream as reExportedFormatDiffStream
} from '../src/index.js';

/**
 * Create a gzipped tar archive with the given entries.
 * @param {Array<{name: string, content: string | Uint8Array}>} entries
 * @returns {Promise<Uint8Array>}
 */
async function createTarGz(entries) {
  const tarEntries = entries.map(entry => {
    const body = typeof entry.content === 'string'
      ? new TextEncoder().encode(entry.content)
      : entry.content;

    return {
      header: {
        name: entry.name,
        type: 'file',
        size: body.length,
        mode: 0o644,
        mtime: new Date()
      },
      data: body
    };
  });

  const tarData = await packTar(tarEntries);
  return new Uint8Array(gzipSync(tarData));
}

describe('formatDiffStream', () => {
  it('should be re-exported from index.js', () => {
    assert.strictEqual(reExportedFormatDiffStream, formatDiffStream);
  });

  it('should yield correct chunks for modified/added/deleted files', () => {
    const left = new Map([
      ['modified.js', new TextEncoder().encode('old content')],
      ['deleted.js', new TextEncoder().encode('deleted content')]
    ]);
    const right = new Map([
      ['modified.js', new TextEncoder().encode('new content')],
      ['added.js', new TextEncoder().encode('added content')]
    ]);

    const chunks = [...formatDiffStream(left, right)];

    assert.strictEqual(chunks.length, 3);

    const added = chunks.find(c => c.status === 'added');
    const deleted = chunks.find(c => c.status === 'deleted');
    const modified = chunks.find(c => c.status === 'modified');

    assert.ok(added);
    assert.strictEqual(added.path, 'added.js');
    assert.strictEqual(added.isBinary, false);
    assert.ok(added.output.includes('new file mode 100644'));

    assert.ok(deleted);
    assert.strictEqual(deleted.path, 'deleted.js');
    assert.ok(deleted.output.includes('deleted file mode 100644'));

    assert.ok(modified);
    assert.strictEqual(modified.path, 'modified.js');
    assert.ok(modified.output.includes('-old content'));
    assert.ok(modified.output.includes('+new content'));
  });

  it('should skip unchanged files (yields nothing)', () => {
    const content = new TextEncoder().encode('same');
    const left = new Map([['file.js', content]]);
    const right = new Map([['file.js', new TextEncoder().encode('same')]]);

    const chunks = [...formatDiffStream(left, right)];
    assert.strictEqual(chunks.length, 0);
  });

  it('should yield in sorted path order', () => {
    const left = new Map([
      ['z.js', new TextEncoder().encode('z')],
      ['a.js', new TextEncoder().encode('a')],
      ['m.js', new TextEncoder().encode('m')]
    ]);
    const right = new Map([
      ['z.js', new TextEncoder().encode('z2')],
      ['a.js', new TextEncoder().encode('a2')],
      ['m.js', new TextEncoder().encode('m2')]
    ]);

    const chunks = [...formatDiffStream(left, right)];
    const paths = chunks.map(c => c.path);
    assert.deepStrictEqual(paths, ['a.js', 'm.js', 'z.js']);
  });

  it('should respect nameOnly mode (output: null)', () => {
    const left = new Map([
      ['file.js', new TextEncoder().encode('old')]
    ]);
    const right = new Map([
      ['file.js', new TextEncoder().encode('new')]
    ]);

    const chunks = [...formatDiffStream(left, right, { nameOnly: true })];
    assert.strictEqual(chunks.length, 1);
    assert.strictEqual(chunks[0].path, 'file.js');
    assert.strictEqual(chunks[0].output, null);
    assert.strictEqual(chunks[0].status, 'modified');
  });

  it('should handle binary files (isBinary: true)', () => {
    const left = new Map([
      ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x47])]
    ]);
    const right = new Map([
      ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x48])]
    ]);

    const chunks = [...formatDiffStream(left, right)];
    assert.strictEqual(chunks.length, 1);
    assert.strictEqual(chunks[0].isBinary, true);
    assert.strictEqual(chunks[0].status, 'modified');
    assert.ok(chunks[0].output.includes('Binary files'));
  });

  it('should handle empty trees', () => {
    const chunks = [...formatDiffStream(new Map(), new Map())];
    assert.strictEqual(chunks.length, 0);
  });
});

describe('diffStream', () => {
  it('should yield chunks end-to-end with inline transport', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' },
      { name: 'package/package.json', content: '{"version":"1.0.0"}' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 2;' },
      { name: 'package/package.json', content: '{"version":"2.0.0"}' }
    ]);

    const chunks = [];
    for await (const chunk of diffStream(
      { transport: 'inline', data: leftTarGz },
      { transport: 'inline', data: rightTarGz }
    )) {
      chunks.push(chunk);
    }

    assert.strictEqual(chunks.length, 2);
    assert.ok(chunks.every(c => c.status === 'modified'));
    assert.ok(chunks.every(c => c.output && c.output.includes('diff --git')));
  });

  it('should reject invalid configs (same validation as diff())', async () => {
    await assert.rejects(
      async () => {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of diffStream(null, { transport: 'url', source: 'http://example.com/a.tgz' })) {
          // should not reach here
        }
      },
      (err) => {
        assert.strictEqual(err.phase, 'FETCH');
        return true;
      }
    );

    await assert.rejects(
      async () => {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of diffStream({ transport: 'url', source: 'http://example.com/a.tgz' }, null)) {
          // should not reach here
        }
      },
      (err) => {
        assert.strictEqual(err.phase, 'FETCH');
        return true;
      }
    );
  });

  it('should yield nothing for identical packages', async () => {
    const tarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' }
    ]);

    const chunks = [];
    for await (const chunk of diffStream(
      { transport: 'inline', data: tarGz },
      { transport: 'inline', data: tarGz }
    )) {
      chunks.push(chunk);
    }

    assert.strictEqual(chunks.length, 0);
  });

  it('should handle added and deleted files', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/deleted.js', content: 'will be deleted' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/added.js', content: 'newly added' }
    ]);

    const chunks = [];
    for await (const chunk of diffStream(
      { transport: 'inline', data: leftTarGz },
      { transport: 'inline', data: rightTarGz }
    )) {
      chunks.push(chunk);
    }

    assert.strictEqual(chunks.length, 2);
    const added = chunks.find(c => c.status === 'added');
    const deleted = chunks.find(c => c.status === 'deleted');
    assert.ok(added);
    assert.ok(deleted);
    assert.strictEqual(added.path, 'added.js');
    assert.strictEqual(deleted.path, 'deleted.js');
  });
});

describe('Parity: diffStream output matches diff()', () => {
  it('should produce byte-identical output when concatenated', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' },
      { name: 'package/package.json', content: '{"version":"1.0.0"}' },
      { name: 'package/deleted.js', content: 'gone' },
      { name: 'package/unchanged.js', content: 'same' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 2;' },
      { name: 'package/package.json', content: '{"version":"2.0.0"}' },
      { name: 'package/added.js', content: 'new file' },
      { name: 'package/unchanged.js', content: 'same' }
    ]);

    const leftConfig = { transport: 'inline', data: leftTarGz };
    const rightConfig = { transport: 'inline', data: rightTarGz };

    // Get batch output
    const batchOutput = await diff(leftConfig, rightConfig);

    // Get streaming output
    const streamParts = [];
    for await (const chunk of diffStream(leftConfig, rightConfig)) {
      if (chunk.output) streamParts.push(chunk.output);
    }
    const streamOutput = streamParts.join('\n');

    assert.strictEqual(streamOutput, batchOutput);
  });

  it('should produce matching stats', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/modified.js', content: 'old' },
      { name: 'package/deleted.js', content: 'gone' },
      { name: 'package/unchanged.js', content: 'same' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/modified.js', content: 'new' },
      { name: 'package/added.js', content: 'fresh' },
      { name: 'package/unchanged.js', content: 'same' }
    ]);

    const leftConfig = { transport: 'inline', data: leftTarGz };
    const rightConfig = { transport: 'inline', data: rightTarGz };

    // Get batch stats
    const batchResult = await diffWithStats(leftConfig, rightConfig);

    // Accumulate streaming stats
    let filesChanged = 0;
    let filesAdded = 0;
    let filesDeleted = 0;
    for await (const chunk of diffStream(leftConfig, rightConfig)) {
      filesChanged++;
      if (chunk.status === 'added') filesAdded++;
      if (chunk.status === 'deleted') filesDeleted++;
    }

    assert.strictEqual(filesChanged, batchResult.filesChanged);
    assert.strictEqual(filesAdded, batchResult.filesAdded);
    assert.strictEqual(filesDeleted, batchResult.filesDeleted);
  });
});

describe('diffToStream', () => {
  it('should produce a valid ReadableStream', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 2;' }
    ]);

    const stream = diffToStream(
      { transport: 'inline', data: leftTarGz },
      { transport: 'inline', data: rightTarGz }
    );

    assert.ok(stream instanceof ReadableStream);
  });

  it('should produce bytes matching diff() output', async () => {
    const leftTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' },
      { name: 'package/package.json', content: '{"version":"1.0.0"}' },
      { name: 'package/deleted.js', content: 'gone' }
    ]);

    const rightTarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 2;' },
      { name: 'package/package.json', content: '{"version":"2.0.0"}' },
      { name: 'package/added.js', content: 'new file' }
    ]);

    const leftConfig = { transport: 'inline', data: leftTarGz };
    const rightConfig = { transport: 'inline', data: rightTarGz };

    // Get batch output
    const batchOutput = await diff(leftConfig, rightConfig);

    // Get stream output
    const stream = diffToStream(leftConfig, rightConfig);
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let streamOutput = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      streamOutput += decoder.decode(value, { stream: true });
    }
    streamOutput += decoder.decode();

    assert.strictEqual(streamOutput, batchOutput);
  });

  it('should produce empty stream for identical packages', async () => {
    const tarGz = await createTarGz([
      { name: 'package/index.js', content: 'const x = 1;' }
    ]);

    const stream = diffToStream(
      { transport: 'inline', data: tarGz },
      { transport: 'inline', data: tarGz }
    );

    const reader = stream.getReader();
    const { done } = await reader.read();
    assert.strictEqual(done, true);
  });
});
