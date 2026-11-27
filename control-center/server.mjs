#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PRODUCT_NAME, PRODUCT_STUDIO_NAME } from "../runtime/product.mjs";
import { ThemeExporter } from "./theme-exporter.mjs";
import { ThemeStore, validateUploadedMedia } from "./theme-store.mjs";

const moduleRoot = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(moduleRoot, "..");
const publicRoot = path.join(moduleRoot, "public");
const productNameRegExp = PRODUCT_NAME.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/video-theme-cover.png", ["video-theme-cover.png", "image/png"]],
  ["/studio-background.png", ["studio-background.png", "image/png"]],
  ["/crystal-studio-background.png", ["crystal-studio-background.png", "image/png"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
]);
const SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
});
const WINDOWS_ACTION_TIMEOUT_MS = 180_000;
const WINDOWS_ACTION_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const THEME_ZIP_LIMIT_BYTES = 32 * 1024 * 1024;

function defaultStateRoot(platform = process.platform) {
  if (platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "CodexDreamSkin");
  }
  return path.join(os.homedir(), "Library", "Application Support", "CodexDreamSkinStudio");
}

function response(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function requestCookie(req, name) {
  const prefix = `${name}=`;
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const value = part.trim();
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return "";
}

function json(res, status, value) {
  response(res, status, `${JSON.stringify(value)}\n`, { "Content-Type": "application/json; charset=utf-8" });
}

function errorStatus(error) {
  return Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status : 500;
}

async function readBody(req, maxBytes) {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > maxBytes) {
    const error = new Error("Request body exceeds its size limit");
    error.status = 413;
    throw error;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error("Request body exceeds its size limit");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function readJson(req) {
  const bytes = await readBody(req, 1024 * 1024);
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    const error = new Error("Request body must be a JSON object");
    error.status = 400;
    throw error;
  }
}

function publicTheme(entry, mediaIds) {
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    fingerprint: entry.fingerprint,
    theme: entry.theme,
    imageMediaId: mediaIds.get(entry._imagePath) ?? null,
    videoMediaId: entry._videoPath ? mediaIds.get(entry._videoPath) ?? null : null,
  };
}

async function readWindowsActionOutput(filePath) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (stat.size > WINDOWS_ACTION_OUTPUT_LIMIT_BYTES) {
      throw new Error("Windows theme action produced too much output.");
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

function waitForWindowsAction(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ code: null, signal: "SIGTERM", timedOut: true });
    }, timeoutMs);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false });
    });
  });
}

async function runWindowsAction({ action, themeId, stateRoot, runtimeRoot, workingRoot }) {
  const script = path.join(runtimeRoot, "scripts", "control-center-action.ps1");
  const args = [
    "-NoProfile",
    "-ExecutionPolicy", "RemoteSigned",
    "-File", script,
    "-Action", action,
    "-StateRoot", stateRoot,
  ];
  if (themeId) args.push("-ThemeId", themeId);
  const actionId = `${process.pid}-${randomBytes(12).toString("hex")}`;
  const stdoutPath = path.join(stateRoot, `.control-center-action-${actionId}.stdout`);
  const stderrPath = path.join(stateRoot, `.control-center-action-${actionId}.stderr`);
  let stdoutHandle;
  let stderrHandle;
  try {
    // Do not pipe PowerShell output through Node. The startup script creates a
    // long-lived watcher and Windows can keep inherited stdout/stderr handles
    // open in that child even after the PowerShell action itself has exited.
    // The captured-pipe runner then waits forever for pipe EOF, leaving the client busy
    // even though the skin is already active. File-backed stdio lets us use
    // the child exit as the completion signal without changing the action
    // script's JSON contract.
    await fs.mkdir(stateRoot, { recursive: true });
    stdoutHandle = await fs.open(stdoutPath, "w");
    stderrHandle = await fs.open(stderrPath, "w");
    const child = spawn("powershell.exe", args, {
      cwd: workingRoot,
      windowsHide: true,
      stdio: ["ignore", stdoutHandle.fd, stderrHandle.fd],
    });
    const outcome = await waitForWindowsAction(child, WINDOWS_ACTION_TIMEOUT_MS);
    await stdoutHandle.close();
    stdoutHandle = null;
    await stderrHandle.close();
    stderrHandle = null;
    const stdout = await readWindowsActionOutput(stdoutPath);
    const stderr = await readWindowsActionOutput(stderrPath);
    if (outcome.timedOut) {
      throw Object.assign(new Error("Windows theme action timed out."), {
        code: "ETIMEDOUT",
        killed: true,
        stdout,
        stderr,
        signal: outcome.signal,
      });
    }
    if (outcome.code !== 0) {
      throw Object.assign(new Error(`PowerShell exited with code ${outcome.code ?? "unknown"}.`), {
        code: outcome.code,
        stdout,
        stderr,
        signal: outcome.signal,
      });
    }
    const line = stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1);
    return line ? JSON.parse(line) : { ok: true, action };
  } catch (error) {
    const raw = [error?.stderr, error?.stdout, error?.message]
      .filter(Boolean)
      .join("\n");
    const timedOut = error?.code === "ETIMEDOUT" || error?.killed || error?.signal === "SIGTERM";
    const message = timedOut
      ? "Windows 主题操作超过 180 秒未完成，请检查 Codex 会话后重试。"
      : /Node\.js \d+ or newer is required/i.test(raw)
        ? "需要 Node.js 22 或更高版本，请重新打开控制中心后重试。"
        : /access to the path|access is denied/i.test(raw)
          ? "无法写入活动主题文件，可能有其他主题操作正在占用；请稍后重试。"
          : new RegExp(`Codex is open without a verified ${productNameRegExp} CDP endpoint`, "i").test(raw)
            ? `${PRODUCT_NAME} 正在运行但尚未开启皮肤调试通道，请重试启动。`
            : /Codex did not expose a verified loopback CDP endpoint/i.test(raw)
              ? "Codex 未能开启本地皮肤调试通道，请先关闭 Codex 后再重试。"
              : /converted the CDP argument into a codex:\/\/ navigation path/i.test(raw)
                ? "当前 Codex 未接受皮肤调试参数，无法启动皮肤。"
                : /Codex did not close within 15 seconds|Codex could not be stopped safely/i.test(raw)
                  ? "Codex 未能安全重启，请先手动关闭 Codex 后再重试。"
          : "Windows 主题操作失败，请稍后重试。";
    throw Object.assign(new Error(message), {
      status: timedOut ? 504 : 500,
      publicMessage: message,
      cause: error,
    });
  } finally {
    if (stdoutHandle) await stdoutHandle.close().catch(() => {});
    if (stderrHandle) await stderrHandle.close().catch(() => {});
    await fs.rm(stdoutPath, { force: true }).catch(() => {});
    await fs.rm(stderrPath, { force: true }).catch(() => {});
  }
}

async function runWindowsImport({ archivePath, stateRoot, runtimeRoot, workingRoot }) {
  const script = path.join(runtimeRoot, "scripts", "control-center-import.ps1");
  const importId = `${process.pid}-${randomBytes(12).toString("hex")}`;
  const stdoutPath = path.join(stateRoot, `.control-center-import-${importId}.stdout`);
  const stderrPath = path.join(stateRoot, `.control-center-import-${importId}.stderr`);
  let stdoutHandle;
  let stderrHandle;
  try {
    stdoutHandle = await fs.open(stdoutPath, "w");
    stderrHandle = await fs.open(stderrPath, "w");
    const child = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File", script,
      "-ArchivePath", archivePath, "-StateRoot", stateRoot,
    ], {
      cwd: workingRoot,
      windowsHide: true,
      stdio: ["ignore", stdoutHandle.fd, stderrHandle.fd],
    });
    const outcome = await waitForWindowsAction(child, WINDOWS_ACTION_TIMEOUT_MS);
    await stdoutHandle.close(); stdoutHandle = null;
    await stderrHandle.close(); stderrHandle = null;
    const stdout = await readWindowsActionOutput(stdoutPath);
    const stderr = await readWindowsActionOutput(stderrPath);
    if (outcome.timedOut) throw Object.assign(new Error("Windows theme import timed out."), { code: "ETIMEDOUT", stderr, stdout });
    if (outcome.code !== 0) throw Object.assign(new Error(`PowerShell exited with code ${outcome.code ?? "unknown"}.`), { stderr, stdout });
    const line = stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1);
    if (!line) throw new Error("Windows theme import returned no result.");
    return JSON.parse(line);
  } catch (error) {
    const timedOut = error?.code === "ETIMEDOUT";
    const message = timedOut ? "主题导入超过 180 秒未完成，请重试。"
      : "主题 ZIP 验证或导入失败，请确认包结构、媒体、清单和 Safe CSS 均有效。";
    throw Object.assign(new Error(message), { status: timedOut ? 504 : 400 });
  } finally {
    if (stdoutHandle) await stdoutHandle.close().catch(() => {});
    if (stderrHandle) await stderrHandle.close().catch(() => {});
    await fs.rm(stdoutPath, { force: true }).catch(() => {});
    await fs.rm(stderrPath, { force: true }).catch(() => {});
  }
}

async function writeStateFile(stateFile, state) {
  if (!stateFile) return;
  const resolved = path.resolve(stateFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, resolved);
}

export async function createControlCenter(options = {}) {
  const platform = options.platform ?? process.platform;
  const host = "127.0.0.1";
  const port = Number.isInteger(options.port) ? options.port : 0;
  const token = options.token ?? randomBytes(24).toString("base64url");
  const stateRoot = path.resolve(options.stateRoot ?? defaultStateRoot(platform));
  const runtimeRoot = path.resolve(options.runtimeRoot ?? path.join(projectRoot, "windows"));
  const injectorPath = path.join(runtimeRoot, "scripts", "injector.mjs");
  const { loadTheme } = await import(pathToFileURL(injectorPath).href);
  const store = new ThemeStore({
    stateRoot,
    bundledThemeRoot: options.bundledThemeRoot ?? path.join(runtimeRoot, "assets"),
    videoCoverPath: options.videoCoverPath ?? path.join(publicRoot, "video-theme-cover.png"),
    loadTheme,
  });
  const clientVersion = options.clientVersion
    ?? (await fs.readFile(path.join(runtimeRoot, "VERSION"), "utf8")).trim();
  const exporter = new ThemeExporter({ stateRoot, store, clientVersion });
  const uploads = new Map();
  const media = new Map();
  const mediaIds = new Map();
  const allowActions = options.allowActions ?? true;
  const embedded = options.embedded === true;
  const importEnabled = embedded && platform === "win32";
  const startupAnimationFile = path.join(stateRoot, "startup-animation.json");
  // Persist the managed path, never a bootstrap-scoped media handle.
  async function validateStartupVideo(videoPath) {
    if (typeof videoPath !== "string" || videoPath.length > 2048) throw new Error("Invalid startup video");
    const rootStat = await fs.lstat(stateRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Invalid state directory");
    const stat = await fs.lstat(videoPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > 32 * 1024 * 1024) throw new Error("Invalid startup video");
    const relative = path.relative(await fs.realpath(stateRoot), await fs.realpath(videoPath));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Startup video must be managed");
    const extension = path.extname(videoPath).toLowerCase();
    if (![".mp4", ".webm"].includes(extension)) throw new Error("Startup video must be MP4 or WebM");
    const handle = await fs.open(videoPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const header = Buffer.alloc(16);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const detected = validateUploadedMedia("video", header.subarray(0, bytesRead));
      if (detected.extension !== extension) throw new Error("Startup video content mismatch");
    } finally { await handle.close(); }
  }

  async function readStartupAnimation() {
    let handle;
    try {
      const stat = await fs.lstat(startupAnimationFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > 4096) return null;
      handle = await fs.open(startupAnimationFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const bytes = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size || bytesRead > 4096) return null;
      const config = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
      if (!config || typeof config !== "object" || Array.isArray(config)
        || Object.keys(config).some((key) => !["videoPath", "videoMediaId"].includes(key))) return null;
      if (!config.videoPath) return null;
      await validateStartupVideo(config.videoPath);
      return mediaIds.get(config.videoPath) ?? null;
    } catch { return null; }
    finally { await handle?.close(); }
  }

  async function saveStartupAnimation(videoPath) {
    await fs.mkdir(stateRoot, { recursive: true });
    const rootStat = await fs.lstat(stateRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Invalid state directory");
    if (videoPath) await validateStartupVideo(videoPath);
    const existing = await fs.lstat(startupAnimationFile).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("Invalid startup configuration");
    const temporary = `${startupAnimationFile}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify({ videoPath })}\n`, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, startupAnimationFile);
    } finally { await fs.rm(temporary, { force: true }); }
  }
  const actionRunner = options.actionRunner ?? ((action) => runWindowsAction({
    ...action,
    runtimeRoot,
    workingRoot: runtimeRoot,
  }));
  const importRunner = options.importRunner ?? ((request) => runWindowsImport({
    ...request,
    runtimeRoot,
    workingRoot: runtimeRoot,
  }));
  let origin = "";

  function authorize(req, mutating = false) {
    const presentedToken = req.headers["x-dreamskin-token"] || requestCookie(req, "dream_skin_control_token");
    if (presentedToken !== token) return false;
    if (mutating && req.headers.origin !== origin) return false;
    return true;
  }

  function registerMedia(file) {
    if (!file) return null;
    if (mediaIds.has(file)) return mediaIds.get(file);
    const id = randomBytes(18).toString("base64url");
    media.set(id, file);
    mediaIds.set(file, id);
    return id;
  }

  async function bootstrap(res) {
    media.clear();
    mediaIds.clear();
    const snapshot = await store.list();
    for (const entry of snapshot.themes) {
      registerMedia(entry._imagePath);
      registerMedia(entry._videoPath);
    }
    json(res, 200, {
      app: {
        version: "1.2.0",
        platform,
        stateRoot,
        clientVersion,
        embedded,
        actionsEnabled: allowActions && platform === "win32",
        importEnabled,
      },
      paused: snapshot.paused,
      warnings: snapshot.warnings,
      themes: snapshot.themes.map((entry) => publicTheme(entry, mediaIds)),
      exports: await exporter.summaries(),
      startupAnimationId: await readStartupAnimation(),
    });
  }

  async function serveMedia(req, res, id) {
    const file = media.get(id);
    if (!file) return json(res, 404, { error: "Media handle expired; refresh the theme library" });
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return json(res, 404, { error: "Media is unavailable" });
    const extension = path.extname(file).toLowerCase();
    const type = extension === ".png" ? "image/png"
      : extension === ".webp" ? "image/webp"
        : extension === ".mp4" ? "video/mp4"
          : extension === ".webm" ? "video/webm" : "image/jpeg";
    const range = req.headers.range;
    if (range && type.startsWith("video/")) {
      const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
      if (!match) return response(res, 416, "", { "Content-Range": `bytes */${stat.size}` });
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= stat.size) {
        return response(res, 416, "", { "Content-Range": `bytes */${stat.size}` });
      }
      const handle = await fs.open(file, "r");
      try {
        const bytes = Buffer.alloc(end - start + 1);
        await handle.read(bytes, 0, bytes.length, start);
        return response(res, 206, bytes, {
          "Accept-Ranges": "bytes",
          "Content-Length": String(bytes.length),
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Type": type,
        });
      } finally {
        await handle.close();
      }
    }
    return response(res, 200, await fs.readFile(file), {
      "Accept-Ranges": type.startsWith("video/") ? "bytes" : "none",
      "Content-Length": String(stat.size),
      "Content-Type": type,
    });
  }

  async function saveTheme(body, updateId = null) {
    const imageUpload = body.imageUploadId ? uploads.get(body.imageUploadId) : null;
    const videoUpload = body.videoUploadId ? uploads.get(body.videoUploadId) : null;
    if (body.imageUploadId && imageUpload?.kind !== "image") throw Object.assign(new Error("Image upload expired"), { status: 400 });
    if (body.videoUploadId && videoUpload?.kind !== "video") throw Object.assign(new Error("Video upload expired"), { status: 400 });
    const saved = await store.save({
      draft: body.draft,
      preserveOptionalFields: body.preserveOptionalFields,
      sourceId: updateId ?? body.sourceId,
      imageUpload,
      videoUpload,
      inheritVideo: body.inheritVideo !== false,
      mediaMode: body.mediaMode,
      updateId,
    });
    uploads.clear();
    registerMedia(saved._imagePath);
    registerMedia(saved._videoPath);
    return saved;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin || "http://127.0.0.1");
      if (req.method === "GET" && STATIC_FILES.has(url.pathname)) {
        const [name, type] = STATIC_FILES.get(url.pathname);
        const headers = { "Content-Type": type };
        if (url.pathname === "/" && url.searchParams.get("token") === token) {
          headers["Set-Cookie"] = `dream_skin_control_token=${token}; Max-Age=86400; Path=/; HttpOnly; SameSite=Strict`;
        }
        const body = name === "index.html"
          ? (await fs.readFile(path.join(publicRoot, name), "utf8"))
            .replaceAll("__DREAM_SKIN_PRODUCT_NAME__", PRODUCT_NAME)
            .replaceAll("__DREAM_SKIN_PRODUCT_STUDIO_NAME__", PRODUCT_STUDIO_NAME)
          : await fs.readFile(path.join(publicRoot, name));
        return response(res, 200, body, headers);
      }
      if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "Not found" });
      // Media handles are random, short-lived and disclosed only by the authenticated
      // bootstrap response. Native img/video requests cannot attach custom headers.
      if (req.method === "GET" && url.pathname.startsWith("/api/media/")) {
        return serveMedia(req, res, url.pathname.slice("/api/media/".length));
      }
      const mutating = req.method !== "GET" && req.method !== "HEAD";
      if (!authorize(req, mutating)) return json(res, 403, { error: "Control Center authorization failed" });
      if (req.method === "GET" && url.pathname === "/api/bootstrap") return bootstrap(res);
      if (req.method === "PUT" && url.pathname === "/api/startup-animation") {
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body)
          || Object.keys(body).length !== 1 || !("videoMediaId" in body)
          || (body.videoMediaId !== null && (typeof body.videoMediaId !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(body.videoMediaId)))) {
          return json(res, 400, { error: "请选择有效的启动动画视频，或取消选择" });
        }
        const videoMediaId = body.videoMediaId;
        const videoPath = videoMediaId ? media.get(videoMediaId) : null;
        if (videoMediaId && !videoPath) return json(res, 404, { error: "启动动画视频句柄已过期，请刷新主题库" });
        if (videoPath && ![".mp4", ".webm"].includes(path.extname(videoPath).toLowerCase())) return json(res, 400, { error: "启动动画必须选择视频" });
        await saveStartupAnimation(videoPath ?? null);
        return json(res, 200, { startupAnimationId: videoMediaId || null });
      }
      if (req.method === "POST" && url.pathname === "/api/upload") {
        const kind = url.searchParams.get("kind");
        const limit = kind === "image" ? 10 * 1024 * 1024 : kind === "video" ? 32 * 1024 * 1024 : 0;
        if (!limit) return json(res, 400, { error: "Upload kind must be image or video" });
        const upload = validateUploadedMedia(kind, await readBody(req, limit));
        const uploadId = randomBytes(18).toString("base64url");
        for (const [id, item] of uploads) if (item.kind === kind) uploads.delete(id);
        uploads.set(uploadId, upload);
        return json(res, 201, { uploadId, kind, mediaType: upload.mediaType, bytes: upload.bytes.length });
      }
      if (req.method === "POST" && url.pathname === "/api/themes") {
        const body = await readJson(req);
        const saved = await saveTheme(body);
        return json(res, 201, { theme: publicTheme(saved, mediaIds) });
      }
      const themePath = /^\/api\/themes\/([^/]+)$/u.exec(url.pathname);
      if (req.method === "PUT" && themePath) {
        const body = await readJson(req);
        const themeId = decodeURIComponent(themePath[1]);
        const saved = await saveTheme(body, themeId);
        return json(res, 200, { theme: publicTheme(saved, mediaIds) });
      }
      if (req.method === "DELETE" && themePath) {
        const themeId = decodeURIComponent(themePath[1]);
        await store.remove(themeId);
        return json(res, 200, { id: themeId });
      }
      if (req.method === "POST" && url.pathname === "/api/export") {
        const exported = await exporter.exportPackage(await readJson(req));
        return response(res, 200, exported.archive, {
          "Content-Disposition": `attachment; filename="${exported.filename}"`,
          "Content-Length": String(exported.archive.length),
          "Content-Type": "application/zip",
          "X-DreamSkin-Package-Sha256": exported.record.packageSha256,
          "X-DreamSkin-Package-Version": exported.record.version,
          "X-DreamSkin-Validated-Platforms": "windows,macos",
        });
      }
      if (req.method === "POST" && url.pathname === "/api/import") {
        if (!importEnabled) return json(res, 404, { error: "Theme import is available only in the Windows client" });
        const archive = await readBody(req, THEME_ZIP_LIMIT_BYTES);
        if (archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) {
          return json(res, 400, { error: "Theme import requires a non-empty ZIP file" });
        }
        await fs.mkdir(stateRoot, { recursive: true });
        const archivePath = path.join(stateRoot, `.control-center-import-${process.pid}-${randomBytes(12).toString("hex")}.zip`);
        let result;
        try {
          await fs.writeFile(archivePath, archive, { flag: "wx", mode: 0o600 });
          result = await importRunner({ archivePath, stateRoot });
        } finally {
          await fs.rm(archivePath, { force: true }).catch(() => {});
        }
        return json(res, 201, result);
      }
      if (req.method === "POST" && url.pathname === "/api/action") {
        if (!allowActions) return json(res, 409, { error: "Platform actions are disabled" });
        if (platform !== "win32") return json(res, 501, { error: "Control Center actions currently require Windows" });
        const body = await readJson(req);
        if (!new Set(["apply", "pause", "resume", "start", "restart", "reconnect", "restore"]).has(body.action)) {
          return json(res, 400, { error: "Unknown action" });
        }
        let themeId = null;
        if (body.action === "apply") {
          const snapshot = await store.list();
          const selected = snapshot.themes.find((entry) => entry.id === body.themeId && entry.kind === "saved");
          if (!selected) return json(res, 404, { error: "Saved theme not found" });
          themeId = selected.id;
        }
        const result = await actionRunner({ action: body.action, themeId, stateRoot });
        if (result?.ok === false) {
          return json(res, 409, { error: result.message || "Windows theme action did not complete." });
        }
        return json(res, 200, result);
      }
      return json(res, 404, { error: "Not found" });
    } catch (error) {
      const status = errorStatus(error);
      return json(res, status, {
        error: status === 500 ? error.publicMessage ?? "Control Center operation failed" : error.message,
        ...(options.exposeErrors ? { detail: error?.stack ?? String(error) } : {}),
      });
    }
  });

  await store.initialize();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  origin = `http://${host}:${address.port}`;
  const url = `${origin}/?token=${encodeURIComponent(token)}`;
  await writeStateFile(options.stateFile, {
    pid: process.pid,
    origin,
    url,
    token,
    stateRoot,
    runtimeRoot,
    embedded,
    startedAt: new Date().toISOString(),
  });
  return {
    server,
    origin,
    url,
    token,
    stateRoot,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function parseArguments(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--embedded") {
      result.embedded = true;
      continue;
    }
    if (!new Set(["--port", "--state-file", "--state-root", "--runtime-root"]).has(flag)) throw new Error(`Unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${flag}`);
    result[flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    index += 1;
  }
  if (result.port !== undefined) {
    result.port = Number(result.port);
    if (!Number.isInteger(result.port) || result.port < 0 || result.port > 65535) throw new Error("Invalid port");
  }
  return result;
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  try {
    const controlCenter = await createControlCenter(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({ url: controlCenter.url, pid: process.pid })}\n`);
    const shutdown = async () => {
      await controlCenter.close().catch(() => {});
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    process.stderr.write(`Control Center failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
