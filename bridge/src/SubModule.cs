using System;
using System.IO;
using TaleWorlds.Library;
using TaleWorlds.MountAndBlade;

namespace BannerlordEditorBridge
{
    public class SubModule : MBSubModuleBase
    {
        public const int DefaultPort = 18480;

        private MainThreadDispatcher _dispatcher;
        private OffscreenCaptureManager _captureManager;
        private CapturingDebugManager _debugManager;
        private IDebugManager _originalDebugManager;
        private SceneBridgeHandlers _handlers;
        private BridgeHttpServer _server;
        private string _logPath;
        private bool _initialized;

        protected override void OnSubModuleLoad()
        {
            if (!IsEditorEnvironment())
            {
                return;
            }

            base.OnSubModuleLoad();
            _initialized = true;

            _logPath = Path.Combine(Path.GetTempPath(), "BannerlordEditorBridge.log");
            Log("OnSubModuleLoad starting (wEditor environment verified)...");

            int port = DefaultPort;
            string portEnv = Environment.GetEnvironmentVariable("BANNERLORD_BRIDGE_PORT");
            if (!string.IsNullOrWhiteSpace(portEnv) && int.TryParse(portEnv, out int parsed) && parsed > 1024 && parsed < 65535)
            {
                port = parsed;
            }

            try
            {
                // Wrap DebugManager transparently so managed editor warnings/errors are captured live
                try
                {
                    _originalDebugManager = Debug.DebugManager;
                    if (!(_originalDebugManager is CapturingDebugManager))
                    {
                        _debugManager = new CapturingDebugManager(_originalDebugManager, 500);
                        Debug.DebugManager = _debugManager;
                    }
                    else
                    {
                        _debugManager = (CapturingDebugManager)_originalDebugManager;
                    }
                }
                catch (Exception dbgEx)
                {
                    Log("CapturingDebugManager wrap warning: " + dbgEx.Message);
                }

                _dispatcher = new MainThreadDispatcher();
                _captureManager = new OffscreenCaptureManager(Log);
                _handlers = new SceneBridgeHandlers(_dispatcher, _captureManager, _debugManager, Log);
                _server = new BridgeHttpServer(port, _handlers.Handle, Log);
                _server.Start();
                Log("BannerlordEditorBridge v1.1.0 initialized successfully on port " + port);
            }
            catch (Exception ex)
            {
                Log("Failed to start BannerlordEditorBridge: " + ex);
            }
        }

        protected override void OnApplicationTick(float dt)
        {
            if (!_initialized) return;
            base.OnApplicationTick(dt);
            if (_dispatcher != null && _dispatcher.IsDraining) return;
            _dispatcher?.Drain(32);
            _captureManager?.Tick();
        }

        protected override void OnSubModuleUnloaded()
        {
            if (!_initialized)
            {
                base.OnSubModuleUnloaded();
                return;
            }

            Log("OnSubModuleUnloaded stopping bridge...");
            try
            {
                if (_originalDebugManager != null && Debug.DebugManager == _debugManager)
                {
                    Debug.DebugManager = _originalDebugManager;
                }
            }
            catch { }
            try { _dispatcher?.Shutdown(); } catch { }
            try { _server?.Dispose(); } catch { }
            _server = null;
            _dispatcher = null;
            _captureManager = null;
            _initialized = false;
            base.OnSubModuleUnloaded();
        }

        private static bool IsEditorEnvironment()
        {
            bool hasEditorProcessOrDir = false;
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory ?? string.Empty;
                if (baseDir.IndexOf("wEditor", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    hasEditorProcessOrDir = true;
                }
                else
                {
                    using (System.Diagnostics.Process proc = System.Diagnostics.Process.GetCurrentProcess())
                    {
                        string procName = proc.ProcessName ?? string.Empty;
                        if (procName.IndexOf("wEditor", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            hasEditorProcessOrDir = true;
                        }
                        else if (proc.MainModule != null)
                        {
                            string mainFile = proc.MainModule.FileName ?? string.Empty;
                            if (mainFile.IndexOf("wEditor", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                hasEditorProcessOrDir = true;
                            }
                        }
                    }
                }
            }
            catch
            {
            }

            bool editModeEnabled = false;
            try
            {
                editModeEnabled = MBEditor.EditModeEnabled;
            }
            catch
            {
            }

            return hasEditorProcessOrDir || editModeEnabled;
        }

        private void Log(string message)
        {
            try
            {
                string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "] " + message + Environment.NewLine;
                File.AppendAllText(_logPath, line);
            }
            catch { }
        }
    }
}
