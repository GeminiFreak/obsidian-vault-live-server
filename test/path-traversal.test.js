const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { before, after, test } = require('node:test');
const { pathToFileURL } = require('node:url');

const obsidian = { Plugin: class {}, PluginSettingTab: class {}, TFile: class {} };
const loadModule = Module._load;
let VaultLiveServerPlugin;
try {
  Module._load = function (id, ...args) {
    return id === 'obsidian' ? obsidian : loadModule.call(this, id, ...args);
  };
  VaultLiveServerPlugin = require('../main.js');
} finally {
  Module._load = loadModule;
}

const { isPathInsideRoot, resolveSafeVaultPath } = VaultLiveServerPlugin;
let temp;
let vault;
let sibling;
let plugin;

before(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-path-test-'));
  vault = path.join(temp, 'vault');
  sibling = path.join(temp, 'vault-secret');
  await Promise.all([fs.mkdir(path.join(vault, 'media'), { recursive: true }), fs.mkdir(sibling)]);
  await Promise.all([
    fs.writeFile(path.join(vault, 'note.txt'), 'vault note'),
    fs.writeFile(path.join(vault, 'media', 'clip.mp4'), '0123456789'),
    fs.writeFile(path.join(sibling, 'fixture.txt'), 'outside fixture')
  ]);

  plugin = new VaultLiveServerPlugin();
  plugin.settings = {};
  plugin.getVaultBasePath = () => vault;
  const clip = Object.assign(new obsidian.TFile(), { path: 'media/clip.mp4', extension: 'mp4' });
  plugin.app = {
    vault: { getAbstractFileByPath: (filePath) => filePath === clip.path ? clip : null },
    metadataCache: { getFirstLinkpathDest: () => null }
  };
});

after(async () => {
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

async function request(url, headers = {}) {
  const chunks = [];
  const res = new Writable({
    write(chunk, _, callback) {
      chunks.push(chunk);
      callback();
    }
  });
  res.writeHead = (status, responseHeaders = {}) => {
    res.statusCode = status;
    res.headers = responseHeaders;
    res.headersSent = true;
  };
  const finished = once(res, 'finish');
  await plugin.handleRequest({ url, headers }, res);
  await finished;
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() };
}

test('exports the plugin class and checks strict path containment', () => {
  assert.ok(plugin instanceof obsidian.Plugin);
  const volume = path.parse(vault).root;
  assert.equal(isPathInsideRoot(volume, vault), true);
  assert.equal(isPathInsideRoot(vault + path.sep, path.join(vault, 'note.txt')), true);
  assert.equal(isPathInsideRoot(vault, vault), false);
  assert.equal(isPathInsideRoot(vault, sibling), false);
  assert.equal(isPathInsideRoot(vault, path.join(temp, 'VAULT', 'note.txt')), process.platform === 'win32');
  if (process.platform === 'win32') {
    assert.equal(isPathInsideRoot('C:\\vault', 'D:\\vault\\note.txt'), false);
  }
  assert.equal(resolveSafeVaultPath(vault, '/media\\clip.mp4'), path.join(vault, 'media', 'clip.mp4'));
  assert.equal(resolveSafeVaultPath(vault, '..index.txt'), path.join(vault, '..index.txt'));
  assert.equal(resolveSafeVaultPath(vault, 'note\0.png'), null);
  assert.equal(resolveSafeVaultPath(vault, null), null);
});

test('serves root and nested files with the existing MIME and Range headers', async () => {
  const note = await request('/_vault/note.txt');
  assert.equal(note.status, 200);
  assert.equal(note.body, 'vault note');

  const clip = await request('/_vault/media/clip.mp4');
  assert.equal(clip.status, 200);
  assert.equal(clip.body, '0123456789');
  assert.equal(clip.headers['Content-Type'], 'video/mp4');
  assert.equal(clip.headers['Accept-Ranges'], 'bytes');
  assert.deepEqual(await request('/media/clip.mp4'), clip);

  const partial = await request('/_vault/media/clip.mp4', { range: 'bytes=2-5' });
  assert.equal(partial.status, 206);
  assert.equal(partial.body, '2345');
  assert.equal(partial.headers['Content-Type'], 'video/mp4');
  assert.equal(partial.headers['Content-Range'], 'bytes 2-5/10');
  assert.equal(partial.headers['Content-Length'], 4);

  const invalid = await request('/_vault/media/clip.mp4', { range: 'bytes=10-11' });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers['Content-Range'], 'bytes */10');
});

test('rejects paths outside the vault, Windows absolute forms, and the vault root', async () => {
  for (const url of [
    '/_vault/../secret.txt', '/_vault/%2e%2e/secret.txt', '/%2e%2e/secret.txt',
    '/_vault/foo/../../secret.txt', '/_vault/../vault-secret/fixture.txt',
    '/_vault/..\\secret.txt', '/_vault/..%5csecret.txt', '/_vault/C:/Windows/win.ini',
    '/_vault/%5c%5cserver%5cshare', '/_vault/'
  ]) {
    const response = await request(url);
    assert.equal(response.status, 403, url);
    assert.equal(response.body, 'Forbidden', url);
  }
});

test('returns a clean 400 for malformed URL encodings and null bytes', async () => {
  for (const url of ['/%c0%af', '/%E0%A4%A', '/_vault/note%00.png', '/_vault/note\0.png', '/_vault/note.txt?x=\0']) {
    const response = await request(url);
    assert.equal(response.status, 400, JSON.stringify(url));
    assert.equal(response.body, 'Bad Request');
  }
});

test('returns 404 for missing files, non-directory intermediates and directories', async () => {
  for (const url of ['/_vault/missing.txt', '/_vault/note.txt/child.txt', '/_vault/media']) {
    const response = await request(url);
    assert.equal(response.status, 404, url);
    assert.equal(response.body, 'File not found');
  }
});

test('returns 403 if realpath is denied', async (t) => {
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (target) => {
    if (target === path.join(vault, 'note.txt')) {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return realpath(target);
  });
  const response = await request('/_vault/note.txt');
  assert.equal(response.status, 403);
  assert.equal(response.body, 'Forbidden');
});

test('forbids links outside the vault and serves links that stay inside', async () => {
  const outsideLink = path.join(vault, 'outside-link');
  const insideLink = path.join(vault, 'inside-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    let outsideUrl = '/_vault/outside-link';
    try {
      await fs.symlink(path.join(sibling, 'fixture.txt'), outsideLink, 'file');
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
      await fs.symlink(sibling, outsideLink, 'junction');
      outsideUrl += '/fixture.txt';
    }
    await fs.symlink(path.join(vault, 'media'), insideLink, linkType);

    const outside = await request(outsideUrl);
    assert.equal(outside.status, 403);
    assert.equal(outside.body, 'Forbidden');

    const inside = await request('/_vault/inside-link/clip.mp4');
    assert.equal(inside.status, 200);
    assert.equal(inside.body, '0123456789');
  } finally {
    for (const link of [outsideLink, insideLink]) {
      await fs.unlink(link).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
  }
});

test('rewrites valid asset URLs and ignores malformed or out-of-vault paths', () => {
  const { pathname: vaultPath } = pathToFileURL(vault);
  const { pathname: siblingPath } = pathToFileURL(sibling);
  assert.equal(plugin.rewriteAssetUrl('app://local' + vaultPath + '/media/clip.mp4', vault, ''), '/_vault/media/clip.mp4');
  assert.equal(plugin.rewriteAssetUrl('app://local' + siblingPath + '/fixture.txt', vault, ''), null);
  assert.equal(plugin.rewriteAssetUrl('app://local' + vaultPath + '/%E0%A4%A', vault, ''), null);
  assert.equal(plugin.rewriteAssetUrl('clip%00.mp4', vault, ''), null);
  assert.equal(plugin.rewriteAssetUrl('clip%E0%A4%A.mp4', vault, ''), null);
});
