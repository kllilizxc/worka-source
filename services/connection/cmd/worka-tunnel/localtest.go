//go:build worka_local_test

package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"os"
	"strconv"
)

// This adapter is absent from distributed binaries. Even this test build can
// dial only the local test relay, never an arbitrary unverified TLS endpoint.
func configureLocalTest() error {
	if os.Getenv("TUNWG_TEST_LOCALHOST") != "true" || os.Getenv("TUNWG_API") != "relay.worka.test" {
		return errors.New("local test configuration required")
	}
	port := os.Getenv("TUNWG_TEST_LOCAL_PORT")
	if port == "" {
		port = "443"
	}
	parsed, err := strconv.Atoi(port)
	if err != nil || parsed < 1 || parsed > 65535 {
		return errors.New("invalid local test port")
	}
	if parsed != 443 && os.Getenv("TUNWG_RELAY") != "" {
		return errors.New("HTTPS test transport requires loopback port 443")
	}
	http.DefaultTransport = &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr != "relay.worka.test:443" {
				return nil, errors.New("unexpected local test destination")
			}
			return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
		},
	}
	return nil
}
