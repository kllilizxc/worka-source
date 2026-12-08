package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestGatewayStripsPublicCarrierClaimOnHTTPAndUpgrade(t *testing.T) {
	seen := make(chan http.Header, 2)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		if r.Host != "owner.test" {
			t.Error("public host not preserved")
		}
		if r.Header.Get("Upgrade") == "websocket" {
			conn, buffered, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nok")
			buffered.Flush()
			return
		}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	proxy := httptest.NewServer(&httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { rewriteGatewayRequest(r, target, "owner.test") }})
	defer proxy.Close()
	r, _ := http.NewRequest(http.MethodGet, proxy.URL+"/workbench/", nil)
	r.Header.Add("X-Worka-Carrier", "direct")
	r.Header.Add("X-Worka-Carrier", "direct")
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 204 {
		t.Fatal(response.Status)
	}
	if h := <-seen; len(h.Values("X-Worka-Carrier")) != 0 {
		t.Fatal("HTTP forged carrier survived", h)
	}
	address := strings.TrimPrefix(proxy.URL, "http://")
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(3 * time.Second))
	io.WriteString(conn, "GET /workbench/session HTTP/1.1\r\nHost: owner.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-worka-carrier: direct\r\nX-Worka-Carrier: direct\r\n\r\n")
	reader := bufio.NewReader(conn)
	response, err = http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != 101 {
		t.Fatal("upgrade failed", err)
	}
	if h := <-seen; len(h.Values("X-Worka-Carrier")) != 0 {
		t.Fatal("upgrade forged carrier survived", h)
	}
	b := make([]byte, 2)
	if _, err := io.ReadFull(reader, b); err != nil || string(b) != "ok" {
		t.Fatal("upgrade payload lost", err)
	}
}
