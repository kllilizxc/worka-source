package main

import (
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"testing"
	"time"
)

// TestEdgeBrowserHarness serves the edge's direct-link endpoint in front of a
// local host so a real browser can exercise the whole path. It runs only when
// a harness names the upstream; ordinary test runs skip it.
func TestEdgeBrowserHarness(t *testing.T) {
	upstreamURL := os.Getenv("WORKA_EDGE_HARNESS_UPSTREAM")
	if upstreamURL == "" {
		t.Skip("browser harness only")
	}
	upstream, err := url.Parse(upstreamURL)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host := listener.Addr().String()
	peers := newEdgePeers(upstream, host)
	defer peers.closeAll()
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/remote/v1/owner/peer" {
			peers.handle(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})}
	go server.Serve(listener)
	if err := os.WriteFile(os.Getenv("WORKA_EDGE_HARNESS_READY"), []byte("http://"+host), 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(os.Getenv("WORKA_EDGE_HARNESS_READY") + ".done"); err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = server.Close()
}
