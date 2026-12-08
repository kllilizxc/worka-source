// worka-tunnel terminates browser TLS locally. The relay only routes encrypted
// traffic. Worka's authenticated gateway is the sole permitted upstream.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ntnj/tunwg"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})))
	if err := run(); err != nil {
		// Never print credentials or request data to the host's diagnostics stream.
		slog.Error("tunnel stopped", "reason", err.Error())
		os.Exit(1)
	}
}

func run() error {
	upstreamFlag := flag.String("upstream", "", "Worka loopback gateway URL")
	surface := flag.String("surface", "", "owner, share or preview")
	flag.Parse()
	return runTunnel(os.Stdin, os.Stdout, *upstreamFlag, *surface, tunwg.NewListener)
}

func runTunnel(stdin io.Reader, stdout io.Writer, upstreamValue, surface string, listen func(string) (net.Listener, error)) error {
	upstream, err := validateUpstream(upstreamValue)
	if err != nil {
		return err
	}
	if surface != "owner" && surface != "share" && surface != "preview" {
		return errors.New("invalid surface")
	}
	api := os.Getenv("TUNWG_API")
	if api == "" || strings.ContainsAny(api, "/:@?#\\ \t\n") || strings.ToLower(api) != api {
		return errors.New("explicit relay hostname required")
	}
	if os.Getenv("TUNWG_PATH") == "" || os.Getenv("TUNWG_AUTH") == "" {
		return errors.New("persistent key directory and relay credential required")
	}
	if err := configureLocalTest(); err != nil {
		return err
	}
	os.Setenv("TUNWG_KEY", "worka")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		_, _ = io.Copy(io.Discard, stdin)
		stop()
	}()
	type registration struct {
		listener net.Listener
		err      error
	}
	registered := make(chan registration, 1)
	go func() {
		// A fixed name decouples the public address from the ephemeral upstream port.
		listener, err := listen("worka-v1-" + surface)
		registered <- registration{listener, err}
	}()
	var listener net.Listener
	select {
	case <-ctx.Done():
		go func() {
			if result := <-registered; result.listener != nil {
				_ = result.listener.Close()
			}
		}()
		return nil
	case result := <-registered:
		if result.err != nil {
			return errors.New("relay registration failed")
		}
		listener = result.listener
	}
	defer listener.Close()
	host := fmt.Sprintf("%s.%s", listener.Addr(), api)
	proxy := &httputil.ReverseProxy{
		// The gateway always uses a direct loopback connection, independent of
		// relay transport configuration or environment proxy settings.
		Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			ResponseHeaderTimeout: 65 * time.Second, IdleConnTimeout: 60 * time.Second},
		Rewrite: func(request *httputil.ProxyRequest) {
			request.Out.URL.Scheme = upstream.Scheme
			request.Out.URL.Host = upstream.Host
			request.Out.Host = host
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, _ error) { writeUnavailable(w, r) },
	}
	var peers *edgePeers
	if surface == "owner" {
		peers = newEdgePeers(upstream, host)
		defer peers.closeAll()
	}
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Host != host {
				http.Error(w, "Invalid host", 403)
				return
			}
			if peers != nil && r.URL.Path == "/remote/v1/owner/peer" {
				peers.handle(w, r)
				return
			}
			proxy.ServeHTTP(w, r)
		})}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	// This reports listener registration, not end-to-end reachability. The host
	// must probe its authenticated gateway before presenting a connected state.
	if err := json.NewEncoder(stdout).Encode(map[string]any{"event": "registered", "protocol": 1, "surface": surface, "origin": "https://" + host}); err != nil {
		return err
	}
	select {
	case err := <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			return errors.New("tunnel listener failed")
		}
	case <-ctx.Done():
		// Closing active sockets propagates cancellation to the local gateway.
		return server.Close()
	}
	return nil
}

// The proxy cannot know whether an upstream operation committed. This is a
// presentation failure only: never redirect or replay the original request.
func writeUnavailable(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Worka-Failure-Code", "connection_unavailable")
	document := r.Method == http.MethodGet && (r.Header.Get("Sec-Fetch-Dest") == "document" || r.Header.Get("Sec-Fetch-Dest") == "iframe" || strings.Contains(r.Header.Get("Accept"), "text/html"))
	if document {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(unavailableDocument))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusBadGateway)
	_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"connection_unavailable","message":"暂时连接不上电脑，请稍后重试。"}}`))
}

// This marker is the same one consumed by the host's iframe failure detector.
// No request path, upstream address, credentials or error details enter HTML.
const unavailableDocument = `<!doctype html><html lang="zh-CN" data-worka-gateway-failure="connection_unavailable"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Worka · 连接暂不可用</title><style>body{margin:0;font:16px/1.6 system-ui,sans-serif}main{max-width:28rem;padding:2rem;margin:auto}h1{font-size:1.25rem}a{display:inline-block;padding:.75rem 0;color:inherit}</style></head><body><main><h1>暂时连接不上电脑</h1><p>请保留当前桌面，连接恢复后可继续查看内容。</p><a href="">重新连接</a></main></body></html>`

func validateUpstream(value string) (*url.URL, error) {
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
		return nil, errors.New("upstream must be an explicit loopback HTTP port")
	}
	return u, nil
}
