using System;
using System.Collections.Concurrent;
using System.Threading;

namespace BannerlordEditorBridge
{
    /// <summary>
    /// Executes TaleWorlds Engine / MBEditor calls strictly on Bannerlord's main thread
    /// during MBSubModuleBase.OnApplicationTick(float dt).
    /// </summary>
    public sealed class MainThreadDispatcher
    {
        private sealed class WorkItem
        {
            public Func<object> Action;
            public object Result;
            public Exception Error;
            public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
        }

        private readonly ConcurrentQueue<WorkItem> _queue = new ConcurrentQueue<WorkItem>();
        private volatile bool _alive = true;
        private long _tickCount;
        private bool _draining;   // main thread only

        /// <summary>True while a queued call runs; loading a scene can tick the application again from inside it.</summary>
        public bool IsDraining => _draining;

        public long TickCount => Interlocked.Read(ref _tickCount);

        public T Invoke<T>(Func<T> func, int timeoutMs = 10000)
        {
            if (!_alive)
            {
                throw new InvalidOperationException("Bridge dispatcher is shutting down.");
            }

            var item = new WorkItem
            {
                Action = () => func()
            };

            _queue.Enqueue(item);

            if (!item.Done.Wait(timeoutMs))
            {
                throw new TimeoutException(
                    "Timed out waiting for Bannerlord main thread tick (" + timeoutMs + "ms). " +
                    "Ensure the Bannerlord Editor window is responsive and not blocked by a modal dialog."
                );
            }

            if (item.Error != null)
            {
                throw item.Error;
            }

            return (T)item.Result;
        }

        public void Drain(int maxItemsPerTick = 32)
        {
            if (_draining) return;
            Interlocked.Increment(ref _tickCount);

            int processed = 0;
            while (processed < maxItemsPerTick && _queue.TryDequeue(out WorkItem item))
            {
                _draining = true;
                try
                {
                    item.Result = item.Action();
                }
                catch (Exception ex)
                {
                    item.Error = ex;
                }
                finally
                {
                    _draining = false;
                    item.Done.Set();
                }
                processed++;
            }
        }

        public void Shutdown()
        {
            _alive = false;
            while (_queue.TryDequeue(out WorkItem item))
            {
                item.Error = new OperationCanceledException("Bannerlord Editor Bridge is shutting down.");
                item.Done.Set();
            }
        }
    }
}
