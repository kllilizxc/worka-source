//go:build worka_local_test

package main

import (
	"context"
	"net/http"
	"testing"
)

func TestLocalAdapterKeepsRemoteTLSOutOfScope(t *testing.T) {
	t.Setenv("TUNWG_TEST_LOCALHOST", "true")
	t.Setenv("TUNWG_API", "relay.worka.test")
	t.Setenv("TUNWG_TEST_LOCAL_PORT", "10443")
	t.Setenv("TUNWG_RELAY", "")
	previous := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = previous })
	if err := configureLocalTest(); err != nil {
		t.Fatal(err)
	}
	transport := http.DefaultTransport.(*http.Transport)
	for _, address := range []string{"external.example.com:443", "relay.worka.test:10443", "127.0.0.1:443"} {
		if connection, err := transport.DialContext(context.Background(), "tcp", address); err == nil {
			connection.Close()
			t.Fatalf("accepted unexpected TLS destination %s", address)
		}
	}
	for _, port := range []string{"0", "65536", "external.example.com:443"} {
		t.Setenv("TUNWG_TEST_LOCAL_PORT", port)
		if configureLocalTest() == nil {
			t.Fatalf("accepted invalid loopback port %s", port)
		}
	}
	t.Setenv("TUNWG_TEST_LOCAL_PORT", "10443")
	t.Setenv("TUNWG_RELAY", "true")
	if configureLocalTest() == nil {
		t.Fatal("accepted incompatible HTTPS test transport")
	}
}
