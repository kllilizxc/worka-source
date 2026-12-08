package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/inetaf/tcpproxy"
)

const workaUUID = "12345678-1234-4234-8234-123456789abc"

func TestWorkaWorkspaceConfiguration(t *testing.T) {
	base, err := parseSNIConfig("cloud.example.com=127.0.0.1:8443", "true", "relay.example.com")
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{"relay.example.com", "127.0.0.1:8443"}, {"sub.relay.example.com", "127.0.0.1:8443"},
		{"example.com", "127.0.0.1:8443"}, {"cloud.example.com", "127.0.0.1:8443"},
		{"sub.cloud.example.com", "127.0.0.1:8443"}, {"WORKSPACES.example.com", "127.0.0.1:8443"},
		{"workspaces.example.com.", "127.0.0.1:8443"}, {"*.workspaces.example.com", "127.0.0.1:8443"},
		{"203.0.113.8", "127.0.0.1:8443"}, {"", "127.0.0.1:8443"},
		{"workspaces.example.com", ""}, {"workspaces.example.com", "localhost:8443"},
		{"workspaces.example.com", "203.0.113.8:8443"}, {"workspaces.example.com", "127.0.0.2:8443"},
		{"workspaces.example.com", "127.0.0.1:80"}, {"workspaces.example.com", "[::1]:443"},
		{"workspaces.example.com", "127.0.0.1:00443"}, {"workspaces.example.com", "127.0.0.1:65536"},
	} {
		if _, err := workspaceSNIConfig(base, pair[0], pair[1], "relay.example.com"); err == nil {
			t.Fatalf("accepted invalid configuration %v", pair)
		}
	}
	for _, target := range []string{"127.0.0.1:8443", "[::1]:8443"} {
		if _, err := workspaceSNIConfig(base, "workspaces.example.com", target, "relay.example.com"); err != nil {
			t.Fatal(err)
		}
	}
	if config, err := workspaceSNIConfig(base, "", "", "relay.example.com"); err != nil || config.workspace != nil {
		t.Fatal("optional cloud changed independent relay", err)
	}
	if _, err := parseSNIConfig("*.workspaces.example.com=127.0.0.1:8443", "", "relay.example.com"); err == nil {
		t.Fatal("regular static routes unexpectedly accept wildcard")
	}
	base.routes = append(base.routes, sniRoute{host: workaUUID + ".workspaces.example.com", target: "127.0.0.1:8443"})
	if _, err := workspaceSNIConfig(base, "workspaces.example.com", "127.0.0.1:8443", "relay.example.com"); err == nil {
		t.Fatal("overlapping exact route accepted")
	}
}

func TestWorkaWorkspaceRawSNIRejectsTrailingDot(t *testing.T) {
	if workspaceSNIHost(workaUUID+".workspaces.example.com.", "workspaces.example.com") {
		t.Fatal("raw noncanonical SNI accepted")
	}
}

func TestWorkaWorkspaceTLSAndCloudFailureIsolation(t *testing.T) {
	t.Setenv("TUNWG_API", "relay.example.com")
	apiListener := &tcpproxy.TargetListener{Address: "worka-api"}
	api := httptest.NewUnstartedServer(http.HandlerFunc(sniEchoHandler))
	api.Listener.Close()
	api.Listener = apiListener
	api.StartTLS()
	t.Cleanup(api.Close)
	cloud := newSNITLSBackend(t, true)
	tunnel := newSNITLSBackend(t, false)
	config, err := parseSNIConfig("cloud.example.com="+cloud.Listener.Addr().String(), "true", "relay.example.com")
	if err != nil {
		t.Fatal(err)
	}
	config, err = workspaceSNIConfig(config, "workspaces.example.com", cloud.Listener.Addr().String(), "relay.example.com")
	if err != nil {
		t.Fatal(err)
	}
	var tunnelCalls atomic.Int32
	address, _ := startSNITestProxy(t, config, apiListener, func(_ context.Context, host string) (tcpproxy.Target, bool) {
		tunnelCalls.Add(1)
		if host == "encoded.relay.example.com" {
			return tcpproxy.To(tunnel.Listener.Addr().String()), true
		}
		return nil, false
	})
	for _, host := range []string{"cloud.example.com", workaUUID + ".workspaces.example.com"} {
		connection, err := connectSNI(address, host, []string{"http/1.1"})
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(connection.ConnectionState().PeerCertificates[0].Raw, cloud.Certificate().Raw) {
			t.Fatal("TLS did not pass through to cloud")
		}
		source := connection.LocalAddr().String()
		echo := requestSNIEcho(t, connection, host)
		if echo.RemoteAddr != source {
			t.Fatalf("PROXY source lost for %s", host)
		}
	}
	if tunnelCalls.Load() != 0 {
		t.Fatal("cloud routed through tunnel")
	}
	for _, host := range []string{"workspaces.example.com", "unknown.workspaces.example.com", "12345678-1234-0234-8234-123456789abc.workspaces.example.com", "12345678-1234-4234-1234-123456789abc.workspaces.example.com", "x." + workaUUID + ".workspaces.example.com", "12345678-1234-4234-8234-123456789ABC.workspaces.example.com", workaUUID + ".workspaces.example.com.evil.test"} {
		if connection, err := connectSNI(address, host, nil); err == nil {
			connection.Close()
			t.Fatalf("accepted noncanonical workspace %s", host)
		}
	}
	cloud.Close()
	before := tunnelCalls.Load()
	if connection, err := connectSNI(address, workaUUID+".workspaces.example.com", nil); err == nil {
		connection.Close()
		t.Fatal("stopped cloud accepted connection")
	}
	if tunnelCalls.Load() != before {
		t.Fatal("cloud failure fell through to tunnel")
	}
	for _, host := range []string{"relay.example.com", "encoded.relay.example.com"} {
		connection, err := connectSNI(address, host, []string{"http/1.1"})
		if err != nil {
			t.Fatalf("cloud failure broke %s: %v", host, err)
		}
		requestSNIEcho(t, connection, host)
	}
}
