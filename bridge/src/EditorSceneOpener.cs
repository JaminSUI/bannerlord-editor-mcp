using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using TaleWorlds.Engine;
using TaleWorlds.MountAndBlade;
using Path = System.IO.Path;

namespace BannerlordEditorBridge
{
    /// <summary>
    /// Opens a scene the way a person does: triggers the editor's own "Open Other Scene" menu action (queued, so it runs
    /// from the Qt event loop and not inside OnApplicationTick), then fills the file dialog. Loading a scene from
    /// OnApplicationTick (Scene.Read or MBTestRun.OpenScene) crashes TaleWorlds.Native.dll in Modding Kit builds (v1.4.8 / v1.5.x).
    /// </summary>
    public sealed class EditorSceneOpener
    {
        private const string DialogTitle = "Open Scene";
        private const string ActionName = "actionOpen_Other_Scene";

        private readonly MainThreadDispatcher _dispatcher;
        private readonly Func<Scene> _getActiveScene;
        private readonly Action _releaseCapture;
        private readonly Action<string> _log;
        private readonly object _gate = new object();
        private volatile string _state = "idle";
        private volatile string _detail = "";
        private volatile string _target = "";
        private bool _running;

        public EditorSceneOpener(MainThreadDispatcher dispatcher, Func<Scene> getActiveScene, Action releaseCapture, Action<string> log)
        {
            _dispatcher = dispatcher;
            _getActiveScene = getActiveScene;
            _releaseCapture = releaseCapture;
            _log = log ?? (_ => { });
        }

        public object Status => new { state = _state, target = _target, detail = _detail };

        public BridgeResponse Open(string sceneName, string moduleId, bool discardUnsaved)
        {
            string file = FindSceneFile(sceneName, moduleId, out string error);
            if (file == null) return BridgeResponse.Fail(error, "SCENE_NOT_FOUND");

            lock (_gate)
            {
                if (_running) return BridgeResponse.Fail("Already opening " + _target + " (" + _state + "). Poll editor_status.", "OPEN_IN_PROGRESS");
                _running = true;
            }
            bool started = false;
            try
            {
                IntPtr main = FindMain();
                if (main == IntPtr.Zero) return BridgeResponse.Fail("The editor is not in Edit Mode.", "EDITOR_VIEW_NOT_ACTIVE");
                if (!IsWindowEnabled(main)) return BridgeResponse.Fail("The editor is showing a dialog. Close it first.", "EDITOR_DIALOG_OPEN");

                HashSet<IntPtr> before = new HashSet<IntPtr>(Windows());
                UIntPtr oldScene = UIntPtr.Zero;
                string problem = _dispatcher.Invoke(() =>
                {
                    if (!MBEditor.IsEditModeOn) return "The editor is not in Edit Mode.";
                    if (MBEditor.IsEditorMissionOn()) return "A test mission is running in the editor. Leave it first.";
                    if (GetCurrentThreadId() != GetWindowThreadProcessId(main, IntPtr.Zero)) return "The editor window belongs to another thread.";
                    Scene s = _getActiveScene();
                    if (s != null) oldScene = s.Pointer;
                    _releaseCapture();
                    return QtAction.Trigger(ActionName);
                });
                if (problem != null) return BridgeResponse.Fail(problem, "OPEN_NOT_STARTED");

                Set("waiting_for_file_dialog", file);
                var t = new Thread(() => Run(main, before, oldScene, file, sceneName, discardUnsaved)) { IsBackground = true, Name = "BridgeSceneOpen" };
                t.Start();
                started = true;
                t.Join(8000);   // the Node client gives up after 12 s; larger scenes continue in the background
            }
            finally
            {
                if (!started) lock (_gate) _running = false;
            }
            string state = _state;
            if (state == "failed") return BridgeResponse.Fail(_detail, "OPEN_FAILED");
            return BridgeResponse.Success(new
            {
                status = state,
                sceneName,
                path = file,
                detail = _detail,
                note = state == "opened" ? null : "Not finished yet. Poll editor_status (sceneOpen.state) until 'opened'. 'waiting_for_user' means the editor asks whether to save; the user has to answer."
            });
        }

        private void Set(string state, string target = null, string detail = "")
        {
            if (target != null) _target = target;
            _detail = detail;
            _state = state;
            _log("SceneOpen " + state + " " + (detail.Length > 0 ? detail : _target));
        }

        private void Run(IntPtr main, HashSet<IntPtr> before, UIntPtr oldScene, string file, string sceneName, bool discardUnsaved)
        {
            try
            {
                var clock = Stopwatch.StartNew();
                IntPtr dialog = IntPtr.Zero;
                bool submitted = false;
                long submittedAt = 0;
                var answered = new HashSet<IntPtr>();
                while (clock.ElapsedMilliseconds < 300000)
                {
                    Thread.Sleep(150);
                    List<IntPtr> fresh = Windows().Where(w => !before.Contains(w)).ToList();
                    IntPtr d = fresh.FirstOrDefault(w => ClassOf(w) == "#32770" && TitleOf(w) == DialogTitle);
                    if (d != IntPtr.Zero && !submitted)
                    {
                        dialog = d;
                        Thread.Sleep(400);
                        string fail = Fill(dialog, file);
                        if (fail != null)
                        {
                            PostMessage(dialog, WM_COMMAND, (IntPtr)IDCANCEL, IntPtr.Zero);
                            Set("failed", null, fail);
                            return;
                        }
                        submitted = true;
                        submittedAt = clock.ElapsedMilliseconds;
                        Set("loading");
                        continue;
                    }
                    if (submitted && d != IntPtr.Zero && clock.ElapsedMilliseconds - submittedAt > 5000)
                    {
                        PostMessage(d, WM_COMMAND, (IntPtr)IDCANCEL, IntPtr.Zero);
                        Set("failed", null, "The file dialog did not accept the path.");
                        return;
                    }

                    // A Qt message box: "Do you want to save the scene?"
                    IntPtr prompt = d != IntPtr.Zero || IsWindowEnabled(main) ? IntPtr.Zero
                        : fresh.FirstOrDefault(w => ClassOf(w).StartsWith("Qt5QWindow", StringComparison.Ordinal) && IsWindowEnabled(w));
                    if (prompt != IntPtr.Zero)
                    {
                        if (discardUnsaved && answered.Add(prompt))
                        {
                            _log("SceneOpen answering No to '" + TitleOf(prompt) + "'");
                            PostMessage(prompt, WM_KEYDOWN, (IntPtr)'N', (IntPtr)0x00310001);
                            PostMessage(prompt, WM_KEYUP, (IntPtr)'N', new IntPtr(unchecked((int)0xC0310001)));
                        }
                        else if (!discardUnsaved && _state != "waiting_for_user")
                        {
                            Set("waiting_for_user", null, "The editor shows '" + TitleOf(prompt) + "'. The user has to answer it.");
                        }
                        continue;
                    }
                    if (_state == "waiting_for_user") Set(submitted ? "loading" : "waiting_for_file_dialog");

                    if (!submitted)
                    {
                        // No dialog and nothing modal: the user cancelled, or the menu did nothing.
                        if (clock.ElapsedMilliseconds > 10000 && IsWindowEnabled(main))
                        {
                            Set("failed", null, "The open-scene dialog did not appear, or was cancelled.");
                            return;
                        }
                        continue;
                    }
                    if (TitleOf(main).IndexOf("/" + sceneName + "/", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    try
                    {
                        long sinceSubmit = clock.ElapsedMilliseconds - submittedAt;
                        string now = null;
                        bool changed = false;
                        _dispatcher.Invoke(() =>
                        {
                            Scene s = _getActiveScene();
                            now = s?.GetName();
                            changed = s != null && s.Pointer != oldScene;
                            return true;
                        }, 5000);
                        if (string.Equals(now, sceneName, StringComparison.OrdinalIgnoreCase) && (changed || sinceSubmit > 10000))
                        {
                            Set("opened");
                            return;
                        }
                    }
                    catch (TimeoutException) { }   // the main thread is busy loading
                }
                Set("failed", null, "Timed out after 5 minutes.");
            }
            catch (Exception ex)
            {
                Set("failed", null, ex.Message);
            }
            finally
            {
                lock (_gate) _running = false;
            }
        }

        private static string Fill(IntPtr dialog, string file)
        {
            // Common item dialog: ComboBoxEx32 (0x47C) > ComboBox > Edit; the plain variant has an Edit with id 0x480.
            IntPtr edit = IntPtr.Zero;
            for (int i = 0; i < 20 && edit == IntPtr.Zero; i++)
            {
                IntPtr box = GetDlgItem(dialog, 0x47C);
                if (box != IntPtr.Zero)
                {
                    IntPtr inner = FindWindowEx(box, IntPtr.Zero, "ComboBox", null);
                    edit = FindWindowEx(inner != IntPtr.Zero ? inner : box, IntPtr.Zero, "Edit", null);
                }
                if (edit == IntPtr.Zero) edit = GetDlgItem(dialog, 0x480);
                if (edit == IntPtr.Zero) Thread.Sleep(100);
            }
            if (edit == IntPtr.Zero) return "The file name box was not found in the dialog.";
            SendMessageTimeout(edit, WM_SETTEXT, IntPtr.Zero, file, SMTO_ABORTIFHUNG, 3000, out _);
            var sb = new StringBuilder(1024);
            SendMessageTimeout(edit, WM_GETTEXT, (IntPtr)sb.Capacity, sb, SMTO_ABORTIFHUNG, 3000, out _);
            if (sb.ToString() != file) return "The file name box did not take the path.";
            PostMessage(dialog, WM_COMMAND, (IntPtr)IDOK, IntPtr.Zero);
            return null;
        }

        private static string FindSceneFile(string sceneName, string moduleId, out string error)
        {
            error = null;
            char[] bad = Path.GetInvalidFileNameChars();
            if (string.IsNullOrWhiteSpace(sceneName) || sceneName.IndexOfAny(bad) >= 0 || sceneName.Contains("..") ||
                (moduleId ?? "").IndexOfAny(bad) >= 0 || (moduleId ?? "").Contains(".."))
            {
                error = "sceneName and moduleId must be plain folder names.";
                return null;
            }
            string modules = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName), "..", "..", "Modules"));
            Func<string, string> at = m => Path.Combine(modules, m, "SceneObj", sceneName, "scene.xscene");
            if (!string.IsNullOrWhiteSpace(moduleId))
            {
                if (File.Exists(at(moduleId))) return at(moduleId);
                error = "Scene file not found: " + at(moduleId);
                return null;
            }
            List<string> hits = Directory.GetDirectories(modules).Select(Path.GetFileName).Where(m => File.Exists(at(m))).ToList();
            if (hits.Count == 1) return at(hits[0]);
            error = hits.Count == 0 ? "Scene '" + sceneName + "' was not found in any module."
                : "Scene '" + sceneName + "' exists in several modules (" + string.Join(", ", hits) + "). Pass moduleId.";
            return null;
        }

        // ---------------------------------------------------------------- windows

        private static IntPtr FindMain()
        {
            return Windows().FirstOrDefault(w => TitleOf(w).StartsWith("Edit Mode", StringComparison.Ordinal));
        }

        private static List<IntPtr> Windows()
        {
            var r = new List<IntPtr>();
            uint pid = (uint)Process.GetCurrentProcess().Id;
            EnumWindows((h, l) =>
            {
                GetWindowThreadProcessId(h, out uint p);
                if (p == pid && IsWindowVisible(h)) r.Add(h);
                return true;
            }, IntPtr.Zero);
            return r;
        }

        private static string TitleOf(IntPtr h)
        {
            var sb = new StringBuilder(512);
            InternalGetWindowText(h, sb, sb.Capacity);   // does not send a message, so it cannot hang on a busy main thread
            return sb.ToString();
        }

        private static string ClassOf(IntPtr h)
        {
            var sb = new StringBuilder(256);
            GetClassName(h, sb, sb.Capacity);
            return sb.ToString();
        }

        private const uint WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_KEYDOWN = 0x0100, WM_KEYUP = 0x0101, WM_COMMAND = 0x0111, SMTO_ABORTIFHUNG = 2;
        private const int IDOK = 1, IDCANCEL = 2;
        private delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int InternalGetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr h, int id);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindowEx(IntPtr p, IntPtr after, string cls, string title);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, string l, uint f, uint ms, out IntPtr r);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, StringBuilder l, uint f, uint ms, out IntPtr r);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    }

    /// <summary>Finds a QAction by object name in the editor's own Qt 5 and queues its trigger() slot. Main thread only.</summary>
    internal static class QtAction
    {
        private const string Core = "Qt5Core.dll", Widgets = "Qt5Widgets.dll";
        private const int FindChildrenRecursively = 1, QueuedConnection = 2;

        public static string Trigger(string name)
        {
            IntPtr lib = GetModuleHandle(Widgets);
            IntPtr meta = lib == IntPtr.Zero ? IntPtr.Zero : GetProcAddress(lib, "?staticMetaObject@QAction@@2UQMetaObject@@B");
            IntPtr button = lib == IntPtr.Zero ? IntPtr.Zero : GetProcAddress(lib, "?staticMetaObject@QAbstractButton@@2UQMetaObject@@B");
            if (meta == IntPtr.Zero || GetModuleHandle(Core) == IntPtr.Zero) return "The editor's Qt 5 libraries were not found.";

            IntPtr arg = Marshal.AllocHGlobal(16);   // an empty QGenericArgument
            IntPtr text = IntPtr.Zero;
            try
            {
                Marshal.WriteInt64(arg, 0, 0);
                Marshal.WriteInt64(arg, 8, 0);
                FromUtf16(out text, name, name.Length);
                TopLevelWidgets(out IntPtr list);   // QList data: ref, alloc, begin, end, void* array[]
                if (list == IntPtr.Zero) return "The editor has no windows.";
                int begin = Marshal.ReadInt32(list, 8), end = Marshal.ReadInt32(list, 12);
                for (int i = begin; i < end; i++)
                {
                    IntPtr window = Marshal.ReadIntPtr(list, 16 + i * 8);
                    string slot = "trigger";
                    IntPtr action = FindChild(window, ref text, meta, FindChildrenRecursively);
                    if (action == IntPtr.Zero && button != IntPtr.Zero)
                    {
                        action = FindChild(window, ref text, button, FindChildrenRecursively);
                        slot = "click";
                    }
                    if (action == IntPtr.Zero) continue;
                    return Invoke(action, slot, QueuedConnection, arg, arg, arg, arg, arg, arg, arg, arg, arg, arg)
                        ? null : "The editor did not accept the menu action " + name + ".";
                }
                return "Menu action " + name + " was not found in the editor.";
            }
            finally
            {
                if (text != IntPtr.Zero) FreeString(ref text);
                Marshal.FreeHGlobal(arg);
            }
        }

        /// <summary>Read only: named menu actions and buttons of the editor whose name or text contains the filter.</summary>
        public static List<object> List(string contains)
        {
            var found = new List<object>();
            var seen = new HashSet<IntPtr>();
            TopLevelWidgets(out IntPtr list);
            if (list == IntPtr.Zero) return found;
            int begin = Marshal.ReadInt32(list, 8), end = Marshal.ReadInt32(list, 12);
            for (int i = begin; i < end; i++) Walk(Marshal.ReadIntPtr(list, 16 + i * 8), contains, found, seen, 0);
            return found;
        }

        private static void Walk(IntPtr o, string contains, List<object> found, HashSet<IntPtr> seen, int depth)
        {
            if (o == IntPtr.Zero || depth > 60 || found.Count >= 300 || !seen.Add(o)) return;
            string kind = Inherits(o, "QAction") ? "action" : Inherits(o, "QAbstractButton") ? "button" : null;
            if (kind != null)
            {
                ObjectName(o, out IntPtr n);
                string name = Take(n);
                IntPtr t;
                if (kind == "action") ActionText(o, out t); else ButtonText(o, out t);
                string text = Take(t);
                if ((name + " " + text).IndexOf(contains, StringComparison.OrdinalIgnoreCase) >= 0) found.Add(new { kind, name, text });
            }
            IntPtr data = Marshal.ReadIntPtr(Children(o));   // const QList<QObject*>&
            int begin = Marshal.ReadInt32(data, 8), end = Marshal.ReadInt32(data, 12);
            for (int i = begin; i < end; i++) Walk(Marshal.ReadIntPtr(data, 16 + i * 8), contains, found, seen, depth + 1);
        }

        private static string Take(IntPtr s)
        {
            if (s == IntPtr.Zero) return "";
            string r = Marshal.PtrToStringUni(Utf16(ref s));
            FreeString(ref s);
            return r;
        }

        [DllImport(Core, EntryPoint = "?inherits@QObject@@QEBA_NPEBD@Z", CharSet = CharSet.Ansi)] [return: MarshalAs(UnmanagedType.I1)] private static extern bool Inherits(IntPtr o, string cls);
        [DllImport(Core, EntryPoint = "?children@QObject@@QEBAAEBV?$QList@PEAVQObject@@@@XZ")] private static extern IntPtr Children(IntPtr o);
        [DllImport(Core, EntryPoint = "?objectName@QObject@@QEBA?AVQString@@XZ")] private static extern IntPtr ObjectName(IntPtr o, out IntPtr result);
        [DllImport(Core, EntryPoint = "?utf16@QString@@QEBAPEBGXZ")] private static extern IntPtr Utf16(ref IntPtr s);
        [DllImport(Widgets, EntryPoint = "?text@QAction@@QEBA?AVQString@@XZ")] private static extern IntPtr ActionText(IntPtr o, out IntPtr result);
        [DllImport(Widgets, EntryPoint = "?text@QAbstractButton@@QEBA?AVQString@@XZ")] private static extern IntPtr ButtonText(IntPtr o, out IntPtr result);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string n);
        [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] private static extern IntPtr GetProcAddress(IntPtr m, string n);
        [DllImport(Core, EntryPoint = "?fromUtf16@QString@@SA?AV1@PEBGH@Z", CharSet = CharSet.Unicode)] private static extern IntPtr FromUtf16(out IntPtr result, string s, int n);
        [DllImport(Core, EntryPoint = "??1QString@@QEAA@XZ")] private static extern void FreeString(ref IntPtr s);
        [DllImport(Widgets, EntryPoint = "?topLevelWidgets@QApplication@@SA?AV?$QList@PEAVQWidget@@@@XZ")] private static extern IntPtr TopLevelWidgets(out IntPtr list);
        [DllImport(Core, EntryPoint = "?qt_qFindChild_helper@@YAPEAVQObject@@PEBV1@AEBVQString@@AEBUQMetaObject@@V?$QFlags@W4FindChildOption@Qt@@@@@Z")] private static extern IntPtr FindChild(IntPtr parent, ref IntPtr name, IntPtr meta, int options);
        [DllImport(Core, EntryPoint = "?invokeMethod@QMetaObject@@SA_NPEAVQObject@@PEBDW4ConnectionType@Qt@@VQGenericArgument@@333333333@Z", CharSet = CharSet.Ansi)]
        [return: MarshalAs(UnmanagedType.I1)]
        private static extern bool Invoke(IntPtr o, string member, int type, IntPtr a0, IntPtr a1, IntPtr a2, IntPtr a3, IntPtr a4, IntPtr a5, IntPtr a6, IntPtr a7, IntPtr a8, IntPtr a9);
    }
}
