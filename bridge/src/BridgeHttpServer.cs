using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace BannerlordEditorBridge
{
    /// <summary>
    /// Minimal loopback-only HTTP/1.1 JSON server built on TcpListener so it requires
    /// zero Windows URL ACLs or administrator privileges.
    /// </summary>
    public sealed class BridgeHttpServer : IDisposable
    {
        public delegate BridgeResponse RouteHandler(string method, string path, JObject body);

        private readonly int _port;
        private readonly RouteHandler _handler;
        private readonly Action<string> _log;
        private TcpListener _listener;
        private Thread _acceptThread;
        private volatile bool _running;

        private static readonly JsonSerializerSettings JsonSettings = new JsonSerializerSettings
        {
            NullValueHandling = NullValueHandling.Ignore,
            Formatting = Formatting.None,
            ReferenceLoopHandling = ReferenceLoopHandling.Ignore
        };

        public int Port => _port;
        public bool IsRunning => _running;

        public BridgeHttpServer(int port, RouteHandler handler, Action<string> log)
        {
            _port = port;
            _handler = handler ?? throw new ArgumentNullException(nameof(handler));
            _log = log ?? (_ => { });
        }

        public void Start()
        {
            if (_running) return;

            _listener = new TcpListener(IPAddress.Loopback, _port);
            _listener.Start();
            _running = true;

            _acceptThread = new Thread(AcceptLoop)
            {
                IsBackground = true,
                Name = "BannerlordEditorBridge.HttpAccept"
            };
            _acceptThread.Start();
            _log("HTTP bridge listening on http://127.0.0.1:" + _port);
        }

        private void AcceptLoop()
        {
            while (_running)
            {
                try
                {
                    TcpClient client = _listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(_ => HandleClient(client));
                }
                catch (SocketException)
                {
                    if (!_running) break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _log("AcceptLoop error: " + ex.Message);
                }
            }
        }

        private void HandleClient(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.ReceiveTimeout = 15000;
                    client.SendTimeout = 15000;

                    using (NetworkStream stream = client.GetStream())
                    {
                        if (!TryReadHttpRequest(stream, out string method, out string path, out string bodyText))
                        {
                            WriteJsonResponse(stream, 400, BridgeResponse.Fail("Malformed HTTP request", "BAD_REQUEST"));
                            return;
                        }

                        JObject bodyObj = null;
                        if (!string.IsNullOrWhiteSpace(bodyText))
                        {
                            try
                            {
                                bodyObj = JObject.Parse(bodyText);
                            }
                            catch (Exception ex)
                            {
                                WriteJsonResponse(stream, 400, BridgeResponse.Fail("Invalid JSON body: " + ex.Message, "INVALID_JSON"));
                                return;
                            }
                        }

                        BridgeResponse response;
                        int statusCode = 200;
                        try
                        {
                            response = _handler(method, path, bodyObj ?? new JObject());
                            if (response != null && !response.ok)
                            {
                                statusCode = response.errorCode == "NOT_FOUND" ? 404 : 200;
                            }
                        }
                        catch (TimeoutException tex)
                        {
                            statusCode = 504;
                            response = BridgeResponse.Fail(tex.Message, "TIMEOUT");
                        }
                        catch (Exception ex)
                        {
                            statusCode = 500;
                            response = BridgeResponse.Fail(ex.Message, "INTERNAL_ERROR");
                        }

                        WriteJsonResponse(stream, statusCode, response ?? BridgeResponse.Fail("Null response", "INTERNAL_ERROR"));
                    }
                }
                catch (Exception ex)
                {
                    _log("HandleClient error: " + ex.Message);
                }
            }
        }

        private static bool TryReadHttpRequest(NetworkStream stream, out string method, out string path, out string bodyText)
        {
            method = null;
            path = null;
            bodyText = null;

            // Read headers up to \r\n\r\n
            var headerBytes = new List<byte>(1024);
            byte[] one = new byte[1];
            int matchState = 0;
            const int maxHeaderBytes = 65536;

            while (headerBytes.Count < maxHeaderBytes)
            {
                int n = stream.Read(one, 0, 1);
                if (n <= 0) return false;
                byte b = one[0];
                headerBytes.Add(b);

                if (matchState == 0 && b == '\r') matchState = 1;
                else if (matchState == 1 && b == '\n') matchState = 2;
                else if (matchState == 2 && b == '\r') matchState = 3;
                else if (matchState == 3 && b == '\n') break;
                else matchState = (b == '\r') ? 1 : 0;
            }

            if (matchState != 3) return false;

            string headerBlock = Encoding.ASCII.GetString(headerBytes.ToArray());
            string[] lines = headerBlock.Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length == 0) return false;

            string[] requestParts = lines[0].Split(' ');
            if (requestParts.Length < 2) return false;

            method = requestParts[0].Trim().ToUpperInvariant();
            string rawUrl = requestParts[1].Trim();
            int qIndex = rawUrl.IndexOf('?');
            path = qIndex >= 0 ? rawUrl.Substring(0, qIndex) : rawUrl;

            int contentLength = 0;
            for (int i = 1; i < lines.Length; i++)
            {
                int colon = lines[i].IndexOf(':');
                if (colon <= 0) continue;
                string key = lines[i].Substring(0, colon).Trim();
                string val = lines[i].Substring(colon + 1).Trim();
                if (key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                {
                    int.TryParse(val, out contentLength);
                }
            }

            if (contentLength > 0)
            {
                if (contentLength > 10 * 1024 * 1024) return false;
                byte[] bodyBuf = new byte[contentLength];
                int read = 0;
                while (read < contentLength)
                {
                    int n = stream.Read(bodyBuf, read, contentLength - read);
                    if (n <= 0) break;
                    read += n;
                }
                bodyText = Encoding.UTF8.GetString(bodyBuf, 0, read);
            }
            else
            {
                bodyText = "";
            }

            return true;
        }

        private static void WriteJsonResponse(NetworkStream stream, int statusCode, BridgeResponse payload)
        {
            string json = JsonConvert.SerializeObject(payload, JsonSettings);
            byte[] bodyBytes = Encoding.UTF8.GetBytes(json);

            string statusText = statusCode == 200 ? "OK"
                : statusCode == 400 ? "Bad Request"
                : statusCode == 404 ? "Not Found"
                : statusCode == 504 ? "Gateway Timeout"
                : "Internal Server Error";

            string headers =
                "HTTP/1.1 " + statusCode + " " + statusText + "\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: " + bodyBytes.Length + "\r\n" +
                "Connection: close\r\n\r\n";

            byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
            stream.Write(headerBytes, 0, headerBytes.Length);
            stream.Write(bodyBytes, 0, bodyBytes.Length);
            stream.Flush();
        }

        public void Dispose()
        {
            _running = false;
            try { _listener?.Stop(); } catch { }
            _listener = null;
        }
    }
}
