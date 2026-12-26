using System;
using System.Collections.Generic;
using TaleWorlds.Library;

namespace BannerlordEditorBridge
{
    public sealed class CapturedLogEntry
    {
        public long seq { get; set; }
        public string timestamp { get; set; }
        public string severity { get; set; }
        public string message { get; set; }
        public string stackTrace { get; set; }
        public string source { get; set; }
    }

    /// <summary>
    /// Transparently wraps TaleWorlds.Library.Debug.DebugManager to record managed
    /// errors, warnings, and assertions in a bounded ring buffer while forwarding every call.
    /// </summary>
    public sealed class CapturingDebugManager : IDebugManager
    {
        private readonly IDebugManager _inner;
        private readonly object _lock = new object();
        private readonly Queue<CapturedLogEntry> _entries = new Queue<CapturedLogEntry>(512);
        private readonly HashSet<string> _uniqueWarnings = new HashSet<string>(StringComparer.Ordinal);
        private readonly HashSet<string> _uniqueAsserts = new HashSet<string>(StringComparer.Ordinal);
        private readonly int _capacity;
        private long _seq;

        public IDebugManager Inner => _inner;

        public CapturingDebugManager(IDebugManager inner, int capacity = 500)
        {
            _inner = inner;
            _capacity = Math.Max(64, capacity);
        }

        private void Record(string severity, string message, string stackTrace, string source)
        {
            if (string.IsNullOrEmpty(message)) return;
            lock (_lock)
            {
                _seq++;
                if (_entries.Count >= _capacity)
                {
                    _entries.Dequeue();
                }
                if (source == "Assert" || source == "SilentAssert")
                {
                    _uniqueAsserts.Add(message);
                }
                else if (string.Equals(severity, "warning", StringComparison.OrdinalIgnoreCase))
                {
                    _uniqueWarnings.Add(message);
                }

                _entries.Enqueue(new CapturedLogEntry
                {
                    seq = _seq,
                    timestamp = DateTime.Now.ToString("HH:mm:ss.fff"),
                    severity = severity,
                    message = message,
                    stackTrace = string.IsNullOrEmpty(stackTrace) ? null : stackTrace,
                    source = source
                });
            }
        }

        public long CurrentSeq
        {
            get { lock (_lock) { return _seq; } }
        }

        public int UniqueWarningCount
        {
            get { lock (_lock) { return _uniqueWarnings.Count; } }
        }

        public int UniqueAssertCount
        {
            get { lock (_lock) { return _uniqueAsserts.Count; } }
        }

        public List<CapturedLogEntry> GetEntries(long afterSeq = 0, string severityFilter = null, string keyword = null, int limit = 100)
        {
            var result = new List<CapturedLogEntry>();
            lock (_lock)
            {
                foreach (CapturedLogEntry e in _entries)
                {
                    if (e.seq <= afterSeq) continue;
                    if (!string.IsNullOrWhiteSpace(severityFilter) &&
                        !string.Equals(severityFilter, "all", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(e.severity, severityFilter, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (!string.IsNullOrWhiteSpace(keyword) &&
                        (e.message == null || e.message.IndexOf(keyword, StringComparison.OrdinalIgnoreCase) < 0))
                    {
                        continue;
                    }
                    result.Add(e);
                }
            }
            if (result.Count > limit)
            {
                return result.GetRange(result.Count - limit, limit);
            }
            return result;
        }

        public void Clear()
        {
            lock (_lock) { _entries.Clear(); }
        }

        // ---- IDebugManager forwarding ----

        public void ShowWarning(string message)
        {
            Record("warning", message, null, "ShowWarning");
            _inner?.ShowWarning(message);
        }

        public void ShowError(string message)
        {
            Record("error", message, null, "ShowError");
            _inner?.ShowError(message);
        }

        public void Print(string message, int logLevel = 0, Debug.DebugColor color = Debug.DebugColor.White, ulong debugFilter = 17592186044416UL)
        {
            if (message != null && (
                message.IndexOf("error", StringComparison.OrdinalIgnoreCase) >= 0 ||
                message.IndexOf("warning", StringComparison.OrdinalIgnoreCase) >= 0 ||
                message.IndexOf("exception", StringComparison.OrdinalIgnoreCase) >= 0 ||
                message.IndexOf("failed", StringComparison.OrdinalIgnoreCase) >= 0))
            {
                string sev = message.IndexOf("error", StringComparison.OrdinalIgnoreCase) >= 0 ||
                             message.IndexOf("exception", StringComparison.OrdinalIgnoreCase) >= 0
                    ? "error"
                    : "warning";
                Record(sev, message, null, "Print");
            }
            _inner?.Print(message, logLevel, color, debugFilter);
        }

        public void PrintError(string error, string stackTrace, ulong debugFilter = 17592186044416UL)
        {
            Record("error", error, stackTrace, "PrintError");
            _inner?.PrintError(error, stackTrace, debugFilter);
        }

        public void PrintWarning(string warning, ulong debugFilter = 17592186044416UL)
        {
            Record("warning", warning, null, "PrintWarning");
            _inner?.PrintWarning(warning, debugFilter);
        }

        public void Assert(bool condition, string message, string callerFile = "", string callerMethod = "", int callerLine = 0)
        {
            if (!condition)
            {
                Record("error", "[ASSERT] " + message + " (" + callerFile + ":" + callerLine + " " + callerMethod + ")", null, "Assert");
            }
            _inner?.Assert(condition, message, callerFile, callerMethod, callerLine);
        }

        public void SilentAssert(bool condition, string message = "", bool getDump = false, string callerFile = "", string callerMethod = "", int callerLine = 0)
        {
            if (!condition)
            {
                Record("warning", "[SILENT_ASSERT] " + message + " (" + callerFile + ":" + callerLine + " " + callerMethod + ")", null, "SilentAssert");
            }
            _inner?.SilentAssert(condition, message, getDump, callerFile, callerMethod, callerLine);
        }

        public void AbortGame() => _inner?.AbortGame();
        public void DisplayDebugMessage(string message) => _inner?.DisplayDebugMessage(message);
        public void DoDelayedexit(int returnCode) => _inner?.DoDelayedexit(returnCode);
        public Vec3 GetDebugVector() => _inner != null ? _inner.GetDebugVector() : Vec3.Zero;
        public void RenderDebugFrame(MatrixFrame frame, float lineLength, float time = 0f) => _inner?.RenderDebugFrame(frame, lineLength, time);
        public void RenderDebugLine(Vec3 position, Vec3 direction, uint color = uint.MaxValue, bool depthCheck = false, float time = 0f) => _inner?.RenderDebugLine(position, direction, color, depthCheck, time);
        public void RenderDebugRectWithColor(float left, float bottom, float right, float top, uint color = uint.MaxValue) => _inner?.RenderDebugRectWithColor(left, bottom, right, top, color);
        public void RenderDebugSphere(Vec3 position, float radius, uint color = uint.MaxValue, bool depthCheck = false, float time = 0f) => _inner?.RenderDebugSphere(position, radius, color, depthCheck, time);
        public void RenderDebugText(float screenX, float screenY, string text, uint color = uint.MaxValue, float time = 0f) => _inner?.RenderDebugText(screenX, screenY, text, color, time);
        public void RenderDebugText3D(Vec3 position, string text, uint color = uint.MaxValue, int screenPosOffsetX = 0, int screenPosOffsetY = 0, float time = 0f) => _inner?.RenderDebugText3D(position, text, color, screenPosOffsetX, screenPosOffsetY, time);
        public void ReportMemoryBookmark(string message) => _inner?.ReportMemoryBookmark(message);
        public void SetCrashReportCustomStack(string customStack) => _inner?.SetCrashReportCustomStack(customStack);
        public void SetCrashReportCustomString(string customString) => _inner?.SetCrashReportCustomString(customString);
        public void SetDebugVector(Vec3 value) => _inner?.SetDebugVector(value);
        public void SetTestModeEnabled(bool testModeEnabled) => _inner?.SetTestModeEnabled(testModeEnabled);
        public void ShowMessageBox(string lpText, string lpCaption, uint uType) => _inner?.ShowMessageBox(lpText, lpCaption, uType);
        public void WatchVariable(string name, object value) => _inner?.WatchVariable(name, value);
        public void WriteDebugLineOnScreen(string message) => _inner?.WriteDebugLineOnScreen(message);
    }
}
