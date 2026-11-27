using System.Drawing;

namespace CodexDreamSkin.Client;

internal sealed class ClientApplicationContext : ApplicationContext
{
    private readonly ClientOptions _options;
    private readonly RuntimeSupervisor _runtime;
    private readonly NotifyIcon _tray;
    private readonly ToolStripMenuItem _showItem;
    private readonly ToolStripMenuItem _pauseItem;
    private readonly ToolStripMenuItem _resumeItem;
    private ClientWindow? _window;
    private bool _ready;
    private bool _reconnecting;
    private bool _startingCodex;

    public ClientApplicationContext(ClientOptions options)
    {
        _options = options;
        _runtime = new RuntimeSupervisor(options);
        _showItem = new ToolStripMenuItem("显示控制中心") { Enabled = false };
        _pauseItem = new ToolStripMenuItem("暂停皮肤") { Enabled = false };
        _resumeItem = new ToolStripMenuItem("继续显示") { Enabled = false };
        var startItem = new ToolStripMenuItem("启动 / 重新应用 Codex") { Enabled = false };
        var restartItem = new ToolStripMenuItem("重启 Codex") { Enabled = false };
        var restoreItem = new ToolStripMenuItem("完整恢复官方外观") { Enabled = false };
        var exitItem = new ToolStripMenuItem("退出客户端");

        _showItem.Click += (_, _) => _window?.ShowClient();
        _pauseItem.Click += async (_, _) => await RunActionAsync("pause", _pauseItem);
        _resumeItem.Click += async (_, _) => await RunActionAsync("resume", _resumeItem);
        startItem.Click += async (_, _) => await RunActionAsync("start", startItem);
        restartItem.Click += async (_, _) => await RunActionAsync("restart", restartItem);
        restoreItem.Click += async (_, _) => await RunActionAsync("restore", restoreItem);
        exitItem.Click += (_, _) => ExitClient();

        var menu = new ContextMenuStrip();
        menu.Items.Add(_showItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_pauseItem);
        menu.Items.Add(_resumeItem);
        menu.Items.Add(startItem);
        menu.Items.Add(restartItem);
        menu.Items.Add(restoreItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(exitItem);

        _tray = new NotifyIcon
        {
            Text = options.Product.DisplayName,
            BalloonTipTitle = options.Product.DisplayName,
            Visible = true,
            ContextMenuStrip = menu,
            Icon = LoadIcon(options),
        };
        _tray.DoubleClick += (_, _) => _window?.ShowClient();
        _ = InitializeAsync(startItem, restartItem, restoreItem);
    }

    private async Task InitializeAsync(ToolStripMenuItem startItem, ToolStripMenuItem restartItem, ToolStripMenuItem restoreItem)
    {
        try
        {
            await _runtime.StartAsync();
            _window = new ClientWindow(_options, _runtime) { StartupAction = RunStartupActionAsync };
            MainForm = _window;
            await _window.InitializeAsync();
            _ready = true;
            _showItem.Enabled = true;
            _pauseItem.Enabled = true;
            _resumeItem.Enabled = true;
            startItem.Enabled = true;
            restartItem.Enabled = true;
            restoreItem.Enabled = true;
            // Reconnect the last active theme after Codex or the client restarts.
            // The action is best effort: a closed Codex session must not prevent
            // the tray client and Control Center from becoming available.
            // Full startup recreates the injector. Do not run it periodically:
            // recovery must be triggered by a verified process/session change.
            _ = RestoreActiveThemeAsync();
            if (_options.ShowWindow) _window.ShowClient();
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, $"{_options.Product.DisplayName} 客户端无法启动", MessageBoxButtons.OK, MessageBoxIcon.Error);
            ExitClient();
        }
    }

    private async Task RestoreActiveThemeAsync()
    {
        if (_reconnecting || !_ready) return;
        _reconnecting = true;
        try
        {
            using var result = await _runtime.PostActionAsync("reconnect");
            if (result.RootElement.TryGetProperty("message", out var message) &&
                !string.IsNullOrWhiteSpace(message.GetString()))
            {
                _tray.BalloonTipText = message.GetString() ?? "主题已恢复";
                _tray.ShowBalloonTip(1600);
            }
        }
        catch
        {
            // Keep startup usable; the Control Center exposes the manual retry.
        }
        finally { _reconnecting = false; }
    }

    private async Task<string> RunStartupActionAsync(string action)
    {
        if (!_ready) throw new InvalidOperationException("客户端尚未就绪。");
        if (action is not ("start" or "restart")) throw new ArgumentException("Invalid startup action.");
        if (_startingCodex) throw new InvalidOperationException("启动操作正在进行，请稍候。");
        _startingCodex = true;
        try
        {
            // Startup visuals belong to Codex's own pre-React loader. The
            // launcher handles that stage; never substitute an external window.
            using var result = await _runtime.PostActionAsync(action);
            if (result.RootElement.TryGetProperty("ok", out var ok) && ok.ValueKind == System.Text.Json.JsonValueKind.False)
                throw new InvalidOperationException(result.RootElement.TryGetProperty("message", out var failure) ? failure.GetString() : "启动失败。");
            return result.RootElement.TryGetProperty("message", out var message) ? message.GetString() ?? "操作已完成" : "操作已完成";
        }
        finally
        {
            _startingCodex = false;
        }
    }

    private async Task RunActionAsync(string action, ToolStripMenuItem source)
    {
        if (!_ready) return;
        source.Enabled = false;
        try
        {
            string? message;
            if (action is "start" or "restart") message = await RunStartupActionAsync(action);
            else
            {
                using var result = await _runtime.PostActionAsync(action);
                message = result.RootElement.TryGetProperty("message", out var value) ? value.GetString() : "操作已完成";
            }
            if (!string.IsNullOrWhiteSpace(message)) _tray.BalloonTipText = message;
            _tray.BalloonTipTitle = _options.Product.DisplayName;
            _tray.ShowBalloonTip(1800);
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, _options.Product.DisplayName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            source.Enabled = true;
        }
    }

    private void ExitClient()
    {
        if (MainForm is not null) ((ClientWindow)MainForm).ClosePermanently();
        _tray.Visible = false;
        _tray.Dispose();
        _runtime.Dispose();
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _tray.Visible = false;
            _tray.Dispose();
            _runtime.Dispose();
        }
        base.Dispose(disposing);
    }

    private static Icon LoadIcon(ClientOptions options)
    {
        var path = Path.Combine(options.RuntimeRoot, "assets", "codex-dream-skin.ico");
        return File.Exists(path) ? new Icon(path) : SystemIcons.Application;
    }
}
