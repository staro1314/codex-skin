using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CodexDreamSkin.Client;

/// <summary>A short-lived, external startup transition; never modifies the Codex window.</summary>
internal sealed class StartupAnimationWindow : Form
{
    private const string MediaUrl = "https://startup.codex-skin.invalid/video";
    private readonly WebView2 _view = new() { Dock = DockStyle.Fill };
    private readonly FileStream _media;
    private readonly string _mime;
    private readonly TaskCompletionSource<bool> _playing = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly System.Windows.Forms.Timer _deadline = new() { Interval = 30000 };

    private StartupAnimationWindow(FileStream media, string mime)
    {
        _media = media;
        _mime = mime;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(960, 600);
        BackColor = Color.Black;
        ShowInTaskbar = false;
        TopMost = true;
        Controls.Add(_view);
        _deadline.Tick += (_, _) => Close();
        FormClosed += (_, _) => _playing.TrySetResult(false);
    }

    public static bool HasRunningCodex(ClientOptions options)
    {
        try
        {
            var file = new FileInfo(Path.Combine(options.StateRoot, "state.json"));
            if (!file.Exists || file.Length > 32768) return false;
            using var document = JsonDocument.Parse(File.ReadAllText(file.FullName));
            if (!document.RootElement.TryGetProperty("codexExe", out var value)) return false;
            var expected = value.GetString();
            if (string.IsNullOrWhiteSpace(expected)) return false;
            foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(expected)))
            {
                using (process)
                {
                    try
                    {
                        if (string.Equals(process.MainModule?.FileName, expected, StringComparison.OrdinalIgnoreCase)) return true;
                    }
                    catch { }
                }
            }
        }
        catch { }
        return false;
    }

    public static async Task<StartupAnimationWindow?> TryShowAsync(ClientOptions options)
    {
        StartupAnimationWindow? window = null;
        try
        {
            var config = Path.Combine(options.StateRoot, "startup-animation.json");
            ValidateManagedFile(config, options.StateRoot, 4096);
            using var configStream = new FileStream(config, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (configStream.Length is <= 0 or > 4096) return null;
            using var json = await JsonDocument.ParseAsync(configStream);
            if (json.RootElement.ValueKind != JsonValueKind.Object ||
                json.RootElement.EnumerateObject().Any(p => p.Name is not ("videoPath" or "videoMediaId")) ||
                !json.RootElement.TryGetProperty("videoPath", out var value) || value.ValueKind != JsonValueKind.String) return null;
            var path = value.GetString();
            if (string.IsNullOrWhiteSpace(path)) return null;
            ValidateManagedFile(path, options.StateRoot, 32L * 1024 * 1024);
            var extension = Path.GetExtension(path).ToLowerInvariant();
            if (extension is not (".mp4" or ".webm")) return null;
            var media = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            try
            {
                if (media.Length is <= 0 or > 32L * 1024 * 1024) { media.Dispose(); return null; }
                var header = new byte[16];
                var read = media.Read(header);
                var valid = extension == ".mp4"
                    ? read >= 12 && header[4] == 'f' && header[5] == 't' && header[6] == 'y' && header[7] == 'p'
                    : read >= 4 && header[0] == 0x1a && header[1] == 0x45 && header[2] == 0xdf && header[3] == 0xa3;
                if (!valid) { media.Dispose(); return null; }
                media.Position = 0;
                window = new StartupAnimationWindow(media, extension == ".mp4" ? "video/mp4" : "video/webm");
            }
            catch { media.Dispose(); throw; }
            window.Show();
            if (await window.InitializeAsync(options).WaitAsync(TimeSpan.FromSeconds(3))) return window;
        }
        catch { /* An unavailable video must never prevent normal startup. */ }
        window?.Dispose();
        return null;
    }

    private static void ValidateManagedFile(string file, string stateRoot, long maximum)
    {
        var root = Path.GetFullPath(stateRoot).TrimEnd(Path.DirectorySeparatorChar);
        var full = Path.GetFullPath(file);
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new IOException("Unmanaged startup media.");
        for (var current = new FileInfo(full) as FileSystemInfo; current is not null; current = current is FileInfo f ? f.Directory : ((DirectoryInfo)current).Parent)
        {
            if ((current.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Redirected startup media.");
        }
        var info = new FileInfo(full);
        if (!info.Exists || info.Length is <= 0 || info.Length > maximum) throw new IOException("Invalid startup media size.");
    }

    private async Task<bool> InitializeAsync(ClientOptions options)
    {
        var fixedRuntime = Path.Combine(options.RuntimeRoot, "runtime", "webview2");
        var environment = await CoreWebView2Environment.CreateAsync(
            Directory.Exists(fixedRuntime) ? fixedRuntime : null, options.WebViewUserData);
        if (IsDisposed) return false;
        await _view.EnsureCoreWebView2Async(environment);
        if (IsDisposed) return false;
        var core = _view.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsStatusBarEnabled = false;
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.DownloadStarting += (_, e) => e.Cancel = true;
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NavigationStarting += (_, e) => e.Cancel = e.Uri != "about:blank";
        core.WebMessageReceived += (_, e) =>
        {
            if (e.Source != "about:blank") return;
            try { _playing.TrySetResult(e.TryGetWebMessageAsString() == "playing"); } catch { }
        };
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) =>
        {
            if (e.Request.Uri != MediaUrl || e.Request.Method != "GET")
            {
                e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
                return;
            }
            long start = 0, end = _media.Length - 1;
            var range = e.Request.Headers.Contains("Range") ? e.Request.Headers.GetHeader("Range") : null;
            if (range is not null)
            {
                var parts = range.StartsWith("bytes=", StringComparison.Ordinal) ? range[6..].Split('-') : Array.Empty<string>();
                if (parts.Length != 2 || !long.TryParse(parts[0], out start) ||
                    (parts[1].Length > 0 && !long.TryParse(parts[1], out end)) || start < 0 || end < start || end >= _media.Length)
                {
                    e.Response = environment.CreateWebResourceResponse(null, 416, "Range Not Satisfiable", $"Content-Range: bytes */{_media.Length}");
                    return;
                }
            }
            var headers = $"Content-Type: {_mime}\r\nAccept-Ranges: bytes\r\nContent-Length: {end - start + 1}\r\nCache-Control: no-store";
            if (range is not null) headers += $"\r\nContent-Range: bytes {start}-{end}/{_media.Length}";
            e.Response = environment.CreateWebResourceResponse(new MediaSlice(_media, start, end - start + 1), range is null ? 200 : 206, "OK", headers);
        };
        core.NavigateToString("""
            <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src https://startup.codex-skin.invalid; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>html,body{margin:0;background:#101116;height:100%;overflow:hidden}video{width:100%;height:100%;object-fit:contain}span{position:absolute;bottom:20px;left:0;right:0;text-align:center;color:white;font:14px system-ui;text-shadow:0 1px 4px black}</style><video muted autoplay playsinline src="https://startup.codex-skin.invalid/video"></video><span>正在启动 Codex…</span><script>const v=document.querySelector('video');v.onplaying=()=>chrome.webview.postMessage('playing');v.onerror=()=>chrome.webview.postMessage('error');v.play().catch(()=>chrome.webview.postMessage('error'));</script>
            """);
        _deadline.Start();
        return await _playing.Task;
    }

    public async Task FadeOutAsync()
    {
        if (IsDisposed) return;
        _deadline.Stop();
        for (var step = 5; step >= 0 && !IsDisposed; step--)
        {
            Opacity = step / 6d;
            await Task.Delay(35);
        }
        if (!IsDisposed) Close();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _deadline.Dispose(); _view.Dispose(); _media.Dispose(); }
        base.Dispose(disposing);
    }

    private sealed class MediaSlice(FileStream source, long offset, long length) : Stream
    {
        private long _position;
        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => length;
        public override long Position { get => _position; set => Seek(value, SeekOrigin.Begin); }
        public override int Read(byte[] buffer, int start, int count)
        {
            lock (source)
            {
                source.Position = offset + _position;
                var read = source.Read(buffer, start, (int)Math.Min(count, length - _position));
                _position += read;
                return read;
            }
        }
        public override long Seek(long value, SeekOrigin origin)
        {
            var next = origin switch { SeekOrigin.Begin => value, SeekOrigin.Current => _position + value, SeekOrigin.End => length + value, _ => -1 };
            if (next < 0 || next > length) throw new IOException("Invalid media position.");
            return _position = next;
        }
        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
