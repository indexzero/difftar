/**
 * Tests for src/format.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  formatBinaryHeader,
  formatTextDiff,
  formatNameOnly,
  formatDiff,
  formatFileDiff
} from '../src/format.js';

describe('format module', () => {
  describe('formatBinaryHeader', () => {
    it('should format modified binary file', () => {
      const header = formatBinaryHeader('image.png', 'modified');

      assert.ok(header.includes('diff --git a/image.png b/image.png'));
      assert.ok(header.includes('Binary files a/image.png and b/image.png differ'));
    });

    it('should format added binary file', () => {
      const header = formatBinaryHeader('image.png', 'added');

      assert.ok(header.includes('diff --git a/image.png b/image.png'));
      assert.ok(header.includes('new file mode 100644'));
      assert.ok(header.includes('Binary files /dev/null and b/image.png differ'));
    });

    it('should format deleted binary file', () => {
      const header = formatBinaryHeader('image.png', 'deleted');

      assert.ok(header.includes('diff --git a/image.png b/image.png'));
      assert.ok(header.includes('deleted file mode 100644'));
      assert.ok(header.includes('Binary files a/image.png and /dev/null differ'));
    });

    it('should respect noPrefix option', () => {
      const header = formatBinaryHeader('image.png', 'modified', { noPrefix: true });

      assert.ok(header.includes('diff --git image.png image.png'));
      assert.ok(header.includes('Binary files image.png and image.png differ'));
    });

    it('should respect custom prefixes', () => {
      const header = formatBinaryHeader('image.png', 'modified', {
        srcPrefix: 'old/',
        dstPrefix: 'new/'
      });

      assert.ok(header.includes('diff --git old/image.png new/image.png'));
      assert.ok(header.includes('Binary files old/image.png and new/image.png differ'));
    });
  });

  describe('formatTextDiff', () => {
    it('should format modified file diff', () => {
      const patch = `--- a/file.js
+++ b/file.js
@@ -1 +1 @@
-old
+new`;

      const formatted = formatTextDiff('file.js', patch, 'modified');

      assert.ok(formatted.includes('diff --git a/file.js b/file.js'));
      assert.ok(formatted.includes('--- a/file.js'));
      assert.ok(formatted.includes('+++ b/file.js'));
    });

    it('should add new file mode for added files', () => {
      const patch = `--- /dev/null
+++ b/file.js
@@ -0,0 +1 @@
+new content`;

      const formatted = formatTextDiff('file.js', patch, 'added');

      assert.ok(formatted.includes('new file mode 100644'));
    });

    it('should add deleted file mode for deleted files', () => {
      const patch = `--- a/file.js
+++ /dev/null
@@ -1 +0,0 @@
-old content`;

      const formatted = formatTextDiff('file.js', patch, 'deleted');

      assert.ok(formatted.includes('deleted file mode 100644'));
    });
  });

  describe('formatNameOnly', () => {
    it('should format list of paths', () => {
      const paths = ['file1.js', 'file2.js', 'dir/file3.js'];
      const result = formatNameOnly(paths);

      assert.strictEqual(result, 'file1.js\nfile2.js\ndir/file3.js\n');
    });

    it('should return empty string for empty list', () => {
      const result = formatNameOnly([]);
      assert.strictEqual(result, '');
    });

    it('should handle single path', () => {
      const result = formatNameOnly(['only.js']);
      assert.strictEqual(result, 'only.js\n');
    });
  });

  describe('formatDiff', () => {
    it('should format complete diff between trees', () => {
      const left = new Map([
        ['modified.js', new TextEncoder().encode('old content')],
        ['deleted.js', new TextEncoder().encode('deleted content')]
      ]);
      const right = new Map([
        ['modified.js', new TextEncoder().encode('new content')],
        ['added.js', new TextEncoder().encode('added content')]
      ]);

      const result = formatDiff(left, right);

      assert.ok(result.output.length > 0);
      assert.strictEqual(result.filesChanged, 3);
      assert.strictEqual(result.filesAdded, 1);
      assert.strictEqual(result.filesDeleted, 1);
    });

    it('should return empty output for identical trees', () => {
      const content = new TextEncoder().encode('same');
      const left = new Map([['file.js', content]]);
      const right = new Map([['file.js', new TextEncoder().encode('same')]]);

      const result = formatDiff(left, right);

      assert.strictEqual(result.filesChanged, 0);
      assert.strictEqual(result.output, '');
    });

    it('should format binary files as headers only', () => {
      const left = new Map([
        ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x47])]
      ]);
      const right = new Map([
        ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x48])]
      ]);

      const result = formatDiff(left, right);

      assert.ok(result.output.includes('Binary files'));
      assert.ok(!result.output.includes('@@ ')); // No hunk headers
    });

    it('should respect nameOnly option', () => {
      const left = new Map([
        ['file1.js', new TextEncoder().encode('old1')],
        ['file2.js', new TextEncoder().encode('old2')]
      ]);
      const right = new Map([
        ['file1.js', new TextEncoder().encode('new1')],
        ['file2.js', new TextEncoder().encode('new2')]
      ]);

      const result = formatDiff(left, right, { nameOnly: true });

      assert.strictEqual(result.output, 'file1.js\nfile2.js\n');
    });

    it('should treat binary as text with text option', () => {
      const left = new Map([
        ['data.bin', new TextEncoder().encode('old binary')]
      ]);
      const right = new Map([
        ['data.bin', new TextEncoder().encode('new binary')]
      ]);

      const result = formatDiff(left, right, { text: true });

      // Should show actual diff, not binary header
      assert.ok(!result.output.includes('Binary files'));
      assert.ok(result.output.includes('-old binary'));
      assert.ok(result.output.includes('+new binary'));
    });

    it('should sort files alphabetically', () => {
      const left = new Map([
        ['z.js', new TextEncoder().encode('z')],
        ['a.js', new TextEncoder().encode('a')]
      ]);
      const right = new Map([
        ['z.js', new TextEncoder().encode('z2')],
        ['a.js', new TextEncoder().encode('a2')]
      ]);

      const result = formatDiff(left, right);

      const aIndex = result.output.indexOf('a.js');
      const zIndex = result.output.indexOf('z.js');
      assert.ok(aIndex < zIndex);
    });
  });

  describe('formatDiff with structured option', () => {
    it('should return files array when structured is true', () => {
      const left = new Map([
        ['modified.js', new TextEncoder().encode('old content')],
        ['deleted.js', new TextEncoder().encode('deleted content')]
      ]);
      const right = new Map([
        ['modified.js', new TextEncoder().encode('new content')],
        ['added.js', new TextEncoder().encode('added content')]
      ]);

      const result = formatDiff(left, right, { structured: true });

      assert.ok(result.output.length > 0);
      assert.ok(Array.isArray(result.files));
      assert.strictEqual(result.filesChanged, 3);
    });

    it('should include correct file entries with line-level changes for normal files', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('const x = 1;')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('const x = 2;')]
      ]);

      const result = formatDiff(left, right, { structured: true });

      assert.strictEqual(result.files.length, 1);
      const file = result.files[0];
      assert.strictEqual(file.path, 'file.js');
      assert.strictEqual(file.status, 'modified');
      assert.strictEqual(file.isBinary, false);
      assert.strictEqual(file.diffLevel, 'line');
      assert.ok(file.changes.length > 0);
      // Line-level diff returns full lines
      assert.ok(file.changes[0].removed.includes('const x = 1;'));
      assert.ok(file.changes[0].added.includes('const x = 2;'));
    });

    it('should use token-level changes for minified files', () => {
      // Create content that triggers the minified heuristic:
      // few lines (<=5) and large size (>5000 bytes)
      const prefix = 'var a=' + 'x'.repeat(5000) + ';';
      const left = new Map([
        ['bundle.js', new TextEncoder().encode(prefix + 'var b=1;')]
      ]);
      const right = new Map([
        ['bundle.js', new TextEncoder().encode(prefix + 'var b=2;')]
      ]);

      const result = formatDiff(left, right, { structured: true });

      const file = result.files[0];
      assert.strictEqual(file.diffLevel, 'token');
      assert.ok(file.changes.length > 0);
      assert.strictEqual(file.changes[0].removed, '1');
      assert.strictEqual(file.changes[0].added, '2');
    });

    it('should handle added files in structured mode', () => {
      const left = new Map();
      const right = new Map([
        ['new.js', new TextEncoder().encode('new content')]
      ]);

      const result = formatDiff(left, right, { structured: true });

      assert.strictEqual(result.files.length, 1);
      const file = result.files[0];
      assert.strictEqual(file.status, 'added');
      assert.deepStrictEqual(file.changes, []);
      assert.strictEqual(file.isOpaque, true);
      assert.strictEqual(file.oldContent, '');
      assert.strictEqual(file.newContent, 'new content');
      assert.strictEqual(file.oldHash, null);
      assert.match(file.newHash, /^[a-f0-9]{64}$/);
      assert.strictEqual(file.oldByteLength, null);
      assert.strictEqual(file.newByteLength, 11);
    });

    it('should handle deleted files in structured mode', () => {
      const left = new Map([
        ['old.js', new TextEncoder().encode('old content')]
      ]);
      const right = new Map();

      const result = formatDiff(left, right, { structured: true });

      assert.strictEqual(result.files.length, 1);
      const file = result.files[0];
      assert.strictEqual(file.status, 'deleted');
      assert.deepStrictEqual(file.changes, []);
      assert.strictEqual(file.isOpaque, true);
      assert.strictEqual(file.oldContent, 'old content');
      assert.strictEqual(file.newContent, '');
      assert.match(file.oldHash, /^[a-f0-9]{64}$/);
      assert.strictEqual(file.newHash, null);
      assert.strictEqual(file.oldByteLength, 11);
      assert.strictEqual(file.newByteLength, null);
    });

    it('should mark binary files with isBinary true and empty changes', () => {
      const left = new Map([
        ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x47])]
      ]);
      const right = new Map([
        ['image.png', new Uint8Array([0x89, 0x50, 0x4E, 0x48])]
      ]);

      const result = formatDiff(left, right, { structured: true });

      const file = result.files[0];
      assert.strictEqual(file.isBinary, true);
      assert.deepStrictEqual(file.changes, []);
      assert.match(file.oldHash, /^[a-f0-9]{64}$/);
      assert.match(file.newHash, /^[a-f0-9]{64}$/);
      assert.strictEqual(file.oldByteLength, 4);
      assert.strictEqual(file.newByteLength, 4);
    });

    it('should include unchanged files as unchanged in structured mode', () => {
      const left = new Map([
        ['same.js', new TextEncoder().encode('same')]
      ]);
      const right = new Map([
        ['same.js', new TextEncoder().encode('same')]
      ]);

      const result = formatDiff(left, right, { structured: true });

      assert.strictEqual(result.files.length, 1);
      assert.strictEqual(result.files[0].status, 'unchanged');
      assert.deepStrictEqual(result.files[0].changes, []);
      assert.match(result.files[0].oldHash, /^[a-f0-9]{64}$/);
      assert.strictEqual(result.files[0].oldHash, result.files[0].newHash);
      assert.strictEqual(result.files[0].oldByteLength, 4);
      assert.strictEqual(result.files[0].newByteLength, 4);
      assert.ok(result.files[0].elapsedMs >= 0);
    });

    it('should include portable hashes, byte lengths, content, and elapsed time', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('old')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('newer')]
      ]);

      const result = formatDiff(left, right, { structured: true });
      const file = result.files[0];

      assert.match(file.oldHash, /^[a-f0-9]{64}$/);
      assert.match(file.newHash, /^[a-f0-9]{64}$/);
      assert.notStrictEqual(file.oldHash, file.newHash);
      assert.strictEqual(file.oldByteLength, 3);
      assert.strictEqual(file.newByteLength, 5);
      assert.strictEqual(file.oldContent, 'old');
      assert.strictEqual(file.newContent, 'newer');
      assert.ok(file.elapsedMs >= 0);
    });

    it('should omit structured content when dropContent is true', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('old')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('new')]
      ]);

      const result = formatDiff(left, right, {
        structured: true,
        dropContent: true
      });
      const file = result.files[0];

      assert.strictEqual(Object.hasOwn(file, 'oldContent'), false);
      assert.strictEqual(Object.hasOwn(file, 'newContent'), false);
      assert.match(file.oldHash, /^[a-f0-9]{64}$/);
      assert.match(file.newHash, /^[a-f0-9]{64}$/);
    });

    it('should skip formatted output while retaining structured data and counts', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('old')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('new')]
      ]);

      const result = formatDiff(left, right, {
        structured: true,
        skipOutput: true
      });

      assert.strictEqual(result.output, '');
      assert.strictEqual(result.filesChanged, 1);
      assert.strictEqual(result.files.length, 1);
      assert.ok(result.files[0].changes.length > 0);
    });

    it('should pair byte-identical additions and deletions as renames', () => {
      const content = new TextEncoder().encode('moved content');
      const left = new Map([['old.js', content]]);
      const right = new Map([['new.js', content]]);

      const result = formatDiff(left, right, { structured: true });
      const deleted = result.files.find(file => file.path === 'old.js');
      const added = result.files.find(file => file.path === 'new.js');

      assert.strictEqual(result.renames.length, 1);
      assert.deepStrictEqual(result.renames[0], {
        oldPath: 'old.js',
        newPath: 'new.js',
        hash: result.renames[0].hash,
        byteLength: 13
      });
      assert.match(result.renames[0].hash, /^[a-f0-9]{64}$/);
      assert.strictEqual(deleted.diffLevel, 'rename');
      assert.strictEqual(deleted.renamedTo, result.renames[0]);
      assert.strictEqual(added.diffLevel, 'rename');
      assert.strictEqual(added.renamedFrom, result.renames[0]);
      assert.strictEqual(deleted.isOpaque, undefined);
      assert.strictEqual(added.isOpaque, undefined);
    });

    it('should pair content swapped between modified paths as renames', () => {
      const alpha = new TextEncoder().encode('alpha payload');
      const beta = new TextEncoder().encode('beta payload');
      const left = new Map([
        ['alpha.js', alpha],
        ['beta.js', beta]
      ]);
      const right = new Map([
        ['alpha.js', beta],
        ['beta.js', alpha]
      ]);

      const result = formatDiff(left, right, { structured: true });
      const alphaEntry = result.files.find(file => file.path === 'alpha.js');
      const betaEntry = result.files.find(file => file.path === 'beta.js');

      assert.strictEqual(result.renames.length, 2);
      assert.strictEqual(alphaEntry.status, 'modified');
      assert.strictEqual(alphaEntry.diffLevel, 'rename');
      assert.strictEqual(alphaEntry.renamedFrom.oldPath, 'beta.js');
      assert.strictEqual(alphaEntry.renamedTo.newPath, 'beta.js');
      assert.deepStrictEqual(alphaEntry.changes, []);
      assert.strictEqual(betaEntry.status, 'modified');
      assert.strictEqual(betaEntry.diffLevel, 'rename');
      assert.strictEqual(betaEntry.renamedFrom.oldPath, 'alpha.js');
      assert.strictEqual(betaEntry.renamedTo.newPath, 'alpha.js');
      assert.deepStrictEqual(betaEntry.changes, []);
    });

    it('should classify token diffs over the size limit as truncated', () => {
      const left = new Map([
        ['bundle.js', new TextEncoder().encode('const old = 1;')]
      ]);
      const right = new Map([
        ['bundle.js', new TextEncoder().encode('const newer = 2;')]
      ]);

      const result = formatDiff(left, right, {
        structured: true,
        diffMode: 'tokens',
        tokenDiffMaxSize: 8
      });

      assert.strictEqual(result.files[0].diffLevel, 'truncated');
      assert.strictEqual(result.files[0].truncatedReason, 'size-limit');
      assert.deepStrictEqual(result.files[0].changes, []);
      assert.ok(result.output.includes('file size limit exceeded'));
    });

    it('should classify token diffs over the size delta as truncated', () => {
      const left = new Map([
        ['bundle.js', new TextEncoder().encode('aaaa')]
      ]);
      const right = new Map([
        ['bundle.js', new TextEncoder().encode('aaaaaaaa')]
      ]);

      const result = formatDiff(left, right, {
        structured: true,
        diffMode: 'tokens',
        minifiedMinSize: 1,
        tokenDiffMaxSizeDelta: 0.2
      });

      assert.strictEqual(result.files[0].diffLevel, 'truncated');
      assert.strictEqual(result.files[0].truncatedReason, 'size-delta');
      assert.ok(result.output.includes('file size delta exceeded'));
    });

    it('should stop token diffs when the edit budget is exhausted', () => {
      const left = new Map([
        ['bundle.js', new TextEncoder().encode('alpha beta gamma')]
      ]);
      const right = new Map([
        ['bundle.js', new TextEncoder().encode('one two three')]
      ]);

      const result = formatDiff(left, right, {
        structured: true,
        diffMode: 'tokens',
        tokenDiffMaxEditLength: 1
      });

      assert.strictEqual(result.files[0].diffLevel, 'truncated');
      assert.strictEqual(result.files[0].truncatedReason, 'edit-budget');
      assert.deepStrictEqual(result.files[0].changes, []);
      assert.ok(result.output.includes('edit budget exhausted'));
    });

    it('should apply the soft budget to token diffs but not line diffs', () => {
      const left = new Map([
        ['bundle.js', new TextEncoder().encode('const old = 1;')],
        ['lines.js', new TextEncoder().encode('old\n')]
      ]);
      const right = new Map([
        ['bundle.js', new TextEncoder().encode('const newer = 2;')],
        ['lines.js', new TextEncoder().encode('new\n')]
      ]);

      const tokenResult = formatDiff(
        new Map([['bundle.js', left.get('bundle.js')]]),
        new Map([['bundle.js', right.get('bundle.js')]]),
        {
          structured: true,
          diffMode: 'tokens',
          perSpecSoftBudgetMs: 0
        }
      );
      const lineResult = formatDiff(
        new Map([['lines.js', left.get('lines.js')]]),
        new Map([['lines.js', right.get('lines.js')]]),
        {
          structured: true,
          diffMode: 'lines',
          perSpecSoftBudgetMs: 0
        }
      );

      assert.strictEqual(tokenResult.files[0].timeoutEvent, true);
      assert.deepStrictEqual(tokenResult.files[0].changes, []);
      assert.ok(tokenResult.output.includes('comparison time budget exhausted'));
      assert.strictEqual(lineResult.files[0].diffLevel, 'line');
      assert.ok(lineResult.files[0].changes.length > 0);
      assert.ok(lineResult.output.includes('@@ '));
    });

    it('should preserve binary classification for unchanged files', () => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47]);
      const result = formatDiff(
        new Map([['image.png', bytes]]),
        new Map([['image.png', bytes]]),
        { structured: true }
      );

      assert.strictEqual(result.files[0].status, 'unchanged');
      assert.strictEqual(result.files[0].isBinary, true);
    });

    it('should not include files array when structured is false', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('old')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('new')]
      ]);

      const result = formatDiff(left, right);

      assert.strictEqual(result.files, undefined);
    });
  });

  describe('formatDiff with diffMode option', () => {
    it('should produce token-diff output with inline markers and diff header', () => {
      const left = new Map([
        ['file.js', new TextEncoder().encode('const x = 1;')]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode('const x = 2;')]
      ]);

      const result = formatDiff(left, right, { diffMode: 'tokens' });

      assert.ok(result.output.includes('diff --git a/file.js b/file.js'));
      assert.ok(result.output.includes('[-1-]'));
      assert.ok(result.output.includes('{+2+}'));
      assert.ok(result.output.includes('--- a/file.js'));
      assert.ok(result.output.includes('+++ b/file.js'));
    });

    it('should show full content as added marker for new files with diff header', () => {
      const left = new Map();
      const right = new Map([
        ['new.js', new TextEncoder().encode('new content')]
      ]);

      const result = formatDiff(left, right, { diffMode: 'tokens' });

      assert.ok(result.output.includes('diff --git a/new.js b/new.js'));
      assert.ok(result.output.includes('new file mode 100644'));
      assert.ok(result.output.includes('{+new content+}'));
    });

    it('should show full content as deleted marker for removed files with diff header', () => {
      const left = new Map([
        ['old.js', new TextEncoder().encode('old content')]
      ]);
      const right = new Map();

      const result = formatDiff(left, right, { diffMode: 'tokens' });

      assert.ok(result.output.includes('diff --git a/old.js b/old.js'));
      assert.ok(result.output.includes('deleted file mode 100644'));
      assert.ok(result.output.includes('[-old content-]'));
    });

    it('should truncate unchanged context with ...', () => {
      // Use space-separated tokens so the tokenizer produces many small unchanged segments
      const longPrefix = Array.from({ length: 50 }, (_, i) => `var${i}`).join(' = 0; ') + ' = 0; ';
      const longSuffix = Array.from({ length: 50 }, (_, i) => `end${i}`).join(' = 0; ') + ' = 0; ';
      const left = new Map([
        ['file.js', new TextEncoder().encode(longPrefix + 'var OLD = 1;' + longSuffix)]
      ]);
      const right = new Map([
        ['file.js', new TextEncoder().encode(longPrefix + 'var NEW = 1;' + longSuffix)]
      ]);

      const result = formatDiff(left, right, { diffMode: 'tokens', tokenDiffContext: 10 });

      assert.ok(result.output.includes('...'));
      assert.ok(result.output.includes('[-OLD-]'));
      assert.ok(result.output.includes('{+NEW+}'));
    });
  });

  describe('formatFileDiff', () => {
    it('should format modified file', () => {
      const left = new TextEncoder().encode('old');
      const right = new TextEncoder().encode('new');

      const result = formatFileDiff('file.js', left, right);

      assert.ok(result.includes('diff --git'));
      assert.ok(result.includes('-old'));
      assert.ok(result.includes('+new'));
    });

    it('should format added file', () => {
      const right = new TextEncoder().encode('new');

      const result = formatFileDiff('file.js', undefined, right);

      assert.ok(result.includes('new file mode 100644'));
      assert.ok(result.includes('+new'));
    });

    it('should format deleted file', () => {
      const left = new TextEncoder().encode('old');

      const result = formatFileDiff('file.js', left, undefined);

      assert.ok(result.includes('deleted file mode 100644'));
      assert.ok(result.includes('-old'));
    });

    it('should return null for unchanged file', () => {
      const content = new TextEncoder().encode('same');

      const result = formatFileDiff('file.js', content, content);

      assert.strictEqual(result, null);
    });

    it('should format binary file as header', () => {
      const left = new Uint8Array([0x89, 0x50]);
      const right = new Uint8Array([0x89, 0x51]);

      const result = formatFileDiff('image.png', left, right);

      assert.ok(result.includes('Binary files'));
    });

    it('should return null when both undefined', () => {
      const result = formatFileDiff('file.js', undefined, undefined);
      assert.strictEqual(result, null);
    });

    it('should produce token-diff output for minified files in auto mode', () => {
      const prefix = 'var a=' + 'x'.repeat(5000) + ';';
      const left = new TextEncoder().encode(prefix + 'var b=1;');
      const right = new TextEncoder().encode(prefix + 'var b=2;');

      const result = formatFileDiff('bundle.min.js', left, right);

      assert.ok(result.includes('diff --git'));
      assert.ok(result.includes('[-1-]'));
      assert.ok(result.includes('{+2+}'));
    });
  });
});
