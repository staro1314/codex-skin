import fs from 'node:fs/promises';
import path from 'node:path';

const stateRoot = path.join(process.env.LOCALAPPDATA, 'CodexDreamSkin');
const control = JSON.parse(await fs.readFile(path.join(stateRoot, 'control-center.json'), 'utf8'));
const api = async (pathname, method = 'GET', body = null) => {
  const response = await fetch(new URL(pathname, control.origin), {
    method,
    headers: {
      'X-DreamSkin-Token': control.token,
      Origin: control.origin,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${method} ${pathname}: HTTP ${response.status}: ${result.error || 'unknown error'}`);
  return result;
};

const originalTheme = JSON.parse(await fs.readFile(path.join(stateRoot, 'active-theme', 'theme.json'), 'utf8'));
const originalId = originalTheme.id;
const bootstrap = await api('/api/bootstrap');
const source = bootstrap.themes.find((entry) => entry.id === originalId && entry.kind === 'saved');
if (!source?.theme?.video || !source.theme.controls?.windowOpacity) {
  throw new Error('Active saved video theme with opacity settings is required');
}
const originalFingerprint = source.fingerprint;
const originalAlpha = source.theme.controls.windowOpacity.utilitySidePanel;
if (typeof originalAlpha !== 'number') throw new Error('Active utilitySidePanel alpha is missing');
const temporaryAlpha = originalAlpha === 0.35 ? 0.65 : 0.35;
const draft = structuredClone(source.theme);
draft.name = `Codex Skin opacity audit ${Date.now()}`;
draft.videoPerformance = source.theme.video.performance;
draft.controls.windowOpacity.utilitySidePanel = temporaryAlpha;

let temporaryId = null;
let temporaryApplied = false;
let verified = null;
let cleanupError = null;
try {
  const saved = await api('/api/themes', 'POST', {
    sourceId: originalId,
    draft,
    inheritVideo: true,
    mediaMode: 'video',
  });
  temporaryId = saved.theme?.id;
  if (!temporaryId || temporaryId === originalId) throw new Error('Temporary theme ID is invalid');
  await api('/api/action', 'POST', { action: 'apply', themeId: temporaryId });
  temporaryApplied = true;
  const active = JSON.parse(await fs.readFile(path.join(stateRoot, 'active-theme', 'theme.json'), 'utf8'));
  verified = {
    savedId: temporaryId,
    activeId: active.id,
    requestedAlpha: temporaryAlpha,
    activeAlpha: active.controls?.windowOpacity?.utilitySidePanel,
    activeVideo: Boolean(active.video),
  };
  if (active.id !== temporaryId || active.controls?.windowOpacity?.utilitySidePanel !== temporaryAlpha || !active.video) {
    throw new Error(`Saved theme did not become the active video theme: ${JSON.stringify(verified)}`);
  }
} finally {
  try {
    if (temporaryApplied) await api('/api/action', 'POST', { action: 'apply', themeId: originalId });
    if (temporaryId) await api(`/api/themes/${encodeURIComponent(temporaryId)}`, 'DELETE');
    const active = JSON.parse(await fs.readFile(path.join(stateRoot, 'active-theme', 'theme.json'), 'utf8'));
    const after = await api('/api/bootstrap');
    const original = after.themes.find((entry) => entry.id === originalId);
    if (active.id !== originalId || original?.fingerprint !== originalFingerprint ||
      active.controls?.windowOpacity?.utilitySidePanel !== originalAlpha ||
      after.themes.some((entry) => entry.id === temporaryId)) {
      throw new Error('Original theme or temporary-theme cleanup did not verify');
    }
  } catch (error) {
    cleanupError = error;
  }
}
console.log(JSON.stringify({ verified, originalRestored: !cleanupError, cleanupError: cleanupError?.message || null }));
if (cleanupError) process.exitCode = 1;
