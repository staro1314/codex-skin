import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createControlCenter } from '../control-center/server.mjs';

const tinyMp4 = Buffer.from('000000186674797069736f6d00000200', 'hex');

test('startup selection persists across handles and restarts, rejects invalid input and cancels', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-startup-config-'));
  const stateRoot = path.join(root, 'state');
  const configFile = path.join(stateRoot, 'startup-animation.json');
  let center;
  const start = async () => { center = await createControlCenter({ stateRoot, allowActions: false, exposeErrors: true }); };
  const request = (url, body, method = 'PUT') => fetch(`${center.origin}${url}`, {
    method, headers: { 'X-DreamSkin-Token': center.token, Origin: center.origin, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const bootstrap = async () => (await request('/api/bootstrap', undefined, 'GET')).json();
  const set = (videoMediaId) => request('/api/startup-animation', { videoMediaId });
  try {
    await start();
    let snapshot = await bootstrap();
    assert.equal(snapshot.startupAnimationId, null);
    assert.equal((await set(snapshot.themes[0].imageMediaId)).status, 400);
    for (const invalid of [{}, { videoMediaId: 42 }, { videoMediaId: '' }, { videoMediaId: null, unexpected: true }]) {
      assert.equal((await request('/api/startup-animation', invalid)).status, 400);
    }
    const upload = await fetch(`${center.origin}/api/upload?kind=video`, {
      method: 'POST', headers: { 'X-DreamSkin-Token': center.token, Origin: center.origin }, body: tinyMp4,
    });
    assert.equal(upload.status, 201);
    const videoUploadId = (await upload.json()).uploadId;
    const savedResponse = await request('/api/themes', { sourceId: 'bundled', draft: { name: 'Startup config regression' }, videoUploadId, mediaMode: 'video' }, 'POST');
    assert.equal(savedResponse.status, 201, await savedResponse.clone().text());
    const saved = (await savedResponse.json()).theme;
    assert.equal((await set(saved.videoMediaId)).status, 200);
    const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
    assert.deepEqual(Object.keys(config), ['videoPath'], 'Do not persist expiring handles');
    assert.ok(config.videoPath.endsWith('background.mp4'));
    snapshot = await bootstrap();
    const refreshed = snapshot.themes.find(t => t.id === saved.id);
    assert.equal(snapshot.startupAnimationId, refreshed.videoMediaId);
    assert.notEqual(snapshot.startupAnimationId, saved.videoMediaId);
    assert.equal((await set(saved.videoMediaId)).status, 404, 'Expired handle must not overwrite selection');
    await center.close();
    await start();
    snapshot = await bootstrap();
    assert.equal(snapshot.startupAnimationId, snapshot.themes.find(t => t.id === saved.id).videoMediaId);
    assert.equal((await set(null)).status, 200);
    assert.equal((await bootstrap()).startupAnimationId, null);
    for (const invalid of ['{', JSON.stringify({ videoPath: config.videoPath, unknown: true }), ' '.repeat(4097)]) {
      await fs.writeFile(configFile, invalid);
      assert.equal((await bootstrap()).startupAnimationId, null);
    }
    const outside = path.join(root, 'outside.mp4');
    await fs.writeFile(outside, tinyMp4);
    await fs.writeFile(configFile, JSON.stringify({ videoPath: outside }));
    assert.equal((await bootstrap()).startupAnimationId, null);
    await fs.writeFile(configFile, JSON.stringify({ videoPath: config.videoPath }));
    await fs.unlink(config.videoPath);
    assert.equal((await bootstrap()).startupAnimationId, null, 'Missing video must not leave an active selection');
    assert.equal((await fs.readdir(stateRoot)).filter(name => name.endsWith('.tmp')).length, 0);
  } finally {
    await center?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
