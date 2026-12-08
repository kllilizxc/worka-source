package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestUpstreamBoundary(t *testing.T) {
	for _, value := range []string{"https://127.0.0.1:80", "http://localhost:80", "http://192.0.2.1:80", "http://127.0.0.1", "http://u:p@127.0.0.1:80", "http://127.0.0.1:80/workbench", "http://127.0.0.1:80/?token=x", "http://127.0.0.1:80/#x"} {
		if _, err := validateUpstream(value); err == nil {
			t.Errorf("accepted %q", value)
		}
	}
	if _, err := validateUpstream("http://127.0.0.1:45678"); err != nil {
		t.Fatal(err)
	}
}

func TestUnavailableDocumentIsRecognizableAndContainsNoRequestData(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "https://example.invalid/workbench/?token=private-token", nil)
	request.Header.Set("Sec-Fetch-Dest", "iframe")
	response := httptest.NewRecorder()
	writeUnavailable(response, request)
	body := response.Body.String()
	if response.Code != http.StatusBadGateway || !strings.HasPrefix(response.Header().Get("Content-Type"), "text/html") || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("failure response lost its status or cache boundary")
	}
	if !strings.Contains(body, "data-worka-gateway-failure") || !strings.Contains(body, "重新连接") || strings.Contains(body, "private-token") || strings.Contains(body, "example.invalid") || strings.Contains(body, "<script") || strings.Contains(body, "http-equiv") {
		t.Fatal("document must provide bounded feedback without reflecting or automatically reloading the request")
	}
}

func TestUnavailableWriteRemainsStructuredAndNeverRedirects(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "https://example.invalid/workbench/api", strings.NewReader("private-body"))
	request.Header.Set("Accept", "text/html")
	response := httptest.NewRecorder()
	writeUnavailable(response, request)
	var body struct {
		OK bool `json:"ok"`
		Error struct{ Code, Message string } `json:"error"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusBadGateway || body.OK || body.Error.Code != "connection_unavailable" || response.Header().Get("Location") != "" || strings.Contains(response.Body.String(), "private-body") {
		t.Fatal("a failed write must stay failed without disclosing or replaying its body")
	}
}

type fakeTunnelAddr string

func (a fakeTunnelAddr) Network() string { return "tunwg" }
func (a fakeTunnelAddr) String() string  { return string(a) }

type trackedListener struct {
	net.Listener
	closed atomic.Bool
}

func (l *trackedListener) Addr() net.Addr { return fakeTunnelAddr("peer123") }
func (l *trackedListener) Close() error {
	l.closed.Store(true)
	return l.Listener.Close()
}

func TestClosingParentStdinStopsActiveTunnel(t *testing.T) {
	t.Setenv("TUNWG_API", "relay.example")
	t.Setenv("TUNWG_PATH", t.TempDir())
	t.Setenv("TUNWG_AUTH", "test-credential")
	raw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	listener := &trackedListener{Listener: raw}
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- runTunnel(stdinReader, stdoutWriter, "http://127.0.0.1:45678", "owner", func(string) (net.Listener, error) {
			return listener, nil
		})
	}()
	var event map[string]any
	if err := json.NewDecoder(stdoutReader).Decode(&event); err != nil {
		t.Fatal(err)
	}
	if event["origin"] != "https://peer123.relay.example" {
		t.Fatalf("unexpected origin: %v", event["origin"])
	}
	_ = stdinWriter.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected clean exit on stdin EOF, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("tunnel remained alive after parent stdin closed")
	}
	if !listener.closed.Load() {
		t.Fatal("listener was not closed when parent stdin closed")
	}
}

func TestClosingParentStdinDuringRegistrationAbortsAndClosesLateListener(t *testing.T) {
	t.Setenv("TUNWG_API", "relay.example")
	t.Setenv("TUNWG_PATH", t.TempDir())
	t.Setenv("TUNWG_AUTH", "test-credential")
	raw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	listener := &trackedListener{Listener: raw}
	entered := make(chan struct{})
	release := make(chan struct{})
	stdinReader, stdinWriter := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- runTunnel(stdinReader, io.Discard, "http://127.0.0.1:45678", "owner", func(string) (net.Listener, error) {
			close(entered)
			<-release
			return listener, nil
		})
	}()
	<-entered
	_ = stdinWriter.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected clean cancellation on stdin EOF, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("tunnel remained blocked in registration after parent stdin closed")
	}
	close(release)
	deadline := time.Now().Add(3 * time.Second)
	for !listener.closed.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !listener.closed.Load() {
		t.Fatal("late listener was not closed after cancelled registration")
	}
}
