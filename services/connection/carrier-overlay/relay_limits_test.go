package internal

import (
	"bufio"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestWorkaRelaySourceNormalization(t *testing.T) {
	for remote, want := range map[string]string{
		"192.0.2.1:123": "192.0.2.1", "[::ffff:192.0.2.1]:456": "192.0.2.1",
		"[2001:db8:1:2::1]:123": "2001:db8:1:2::/64", "[2001:db8:1:2::ffff]:456": "2001:db8:1:2::/64",
	} {
		if got, err := relaySource(remote); err != nil || got != want {
			t.Fatalf("%s: %s %v", remote, got, err)
		}
	}
	if _, err := relaySource("not-an-address"); err == nil {
		t.Fatal("invalid transport address accepted")
	}
}

func TestWorkaRelayGlobalAndPerSourceAdmission(t *testing.T) {
	a := &relayAdmission{limit: 3, perSource: 2}
	one, ok := a.acquire("one")
	if !ok {
		t.Fatal("first admission")
	}
	two, ok := a.acquire("one")
	if !ok {
		t.Fatal("second admission")
	}
	if _, ok := a.acquire("one"); ok {
		t.Fatal("source cap not enforced")
	}
	three, ok := a.acquire("two")
	if !ok {
		t.Fatal("one source starved another")
	}
	if _, ok := a.acquire("three"); ok {
		t.Fatal("global cap not enforced")
	}
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() { defer wg.Done(); one() }()
	}
	wg.Wait()
	four, ok := a.acquire("three")
	if !ok {
		t.Fatal("released slot not reusable")
	}
	two()
	three()
	four()
	if a.active != 0 || len(a.sources) != 0 {
		t.Fatal("admission state leaked", a.active, a.sources)
	}
}

func TestWorkaRelayCapacityIgnoresForwardedHeadersAndIdleReleases(t *testing.T) {
	a := &relayAdmission{limit: 4, perSource: 1}
	finished := make(chan struct{}, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := acceptRelayUpgrade(w, r, a, 300*time.Millisecond)
		if err != nil {
			return
		}
		defer func() { conn.Close(); finished <- struct{}{} }()
		_, _ = io.Copy(io.Discard, conn)
	}))
	defer server.Close()
	dial := func() net.Conn {
		t.Helper()
		conn, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		t.Cleanup(func() { conn.Close() })
		return conn
	}
	first, err := UpgradeRelayClient(dial(), "relay.test")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second := dial()
	_, err = io.WriteString(second, "GET /relay HTTP/1.1\r\nHost: relay.test\r\nConnection: Upgrade\r\nUpgrade: udp-relay\r\nX-Worka-Relay-Framing: length-v1\r\nX-Forwarded-For: 192.0.2.99\r\nForwarded: for=192.0.2.100\r\n\r\n")
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(second), nil)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 503 {
		t.Fatalf("forged forwarding headers bypassed source cap: %d", response.StatusCode)
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("idle slot did not expire")
	}
	next, err := UpgradeRelayClient(dial(), "relay.test")
	if err != nil {
		t.Fatal("cannot reuse idle slot:", err)
	}
	next.Close()
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("close leaked slot")
	}
}

type relayFailingHijacker struct{ *httptest.ResponseRecorder }

func (relayFailingHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return nil, nil, errors.New("hijack failed")
}
func TestWorkaRelayFailedUpgradeReleasesAdmission(t *testing.T) {
	a := &relayAdmission{limit: 1, perSource: 1}
	r := httptest.NewRequest(http.MethodGet, "https://relay.test/relay", nil)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "udp-relay")
	r.Header.Set(RelayFramingHeader, RelayFramingV1)
	if _, err := acceptRelayUpgrade(relayFailingHijacker{httptest.NewRecorder()}, r, a, time.Second); err == nil {
		t.Fatal("expected failed upgrade")
	}
	if a.active != 0 || len(a.sources) != 0 {
		t.Fatal("failed upgrade leaked source/global admission")
	}
}

type relayDeadlineRecorder struct {
	net.Conn
	mu       sync.Mutex
	calls    int
	deadline time.Time
}

func (c *relayDeadlineRecorder) SetDeadline(at time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls++
	c.deadline = at
	return nil
}
func TestWorkaRelayDeadlineRefreshIsThrottledAndConcurrent(t *testing.T) {
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	raw := &relayDeadlineRecorder{Conn: local}
	start := time.Now()
	conn := &limitedRelayConn{Conn: raw, idle: relayIdleTimeout, refreshedAt: start}
	var wg sync.WaitGroup
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := conn.activity(start.Add(time.Second)); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	for i := 0; i < 100; i++ {
		conn.activity(start.Add(time.Second + 500*time.Millisecond))
	}
	if raw.calls != 1 {
		t.Fatalf("expected one deadline syscall, got %d", raw.calls)
	}
	conn.activity(start.Add(2 * time.Second))
	if raw.calls != 2 || !raw.deadline.Equal(start.Add(2*time.Second+relayIdleTimeout)) {
		t.Fatal("second refresh not applied")
	}
}

func limitedRelayFixture(t *testing.T, idle time.Duration) (net.Conn, *net.UDPConn, *net.UDPConn, <-chan error) {
	t.Helper()
	client, server := net.Pipe()
	udp := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	ingress, backend := udp(), udp()
	a := &relayAdmission{limit: 1, perSource: 1}
	release, _ := a.acquire("test")
	now := time.Now()
	server.SetDeadline(now.Add(idle))
	conn := &limitedRelayConn{Conn: server, release: release, idle: idle, refreshedAt: now}
	result := make(chan error, 1)
	go func() { result <- RelayWithFraming(conn, ingress, backend.LocalAddr()) }()
	t.Cleanup(func() { client.Close(); conn.Close() })
	return client, ingress, backend, result
}
func TestWorkaRelayPartialFrameDoesNotRenewIdle(t *testing.T) {
	client, _, _, result := limitedRelayFixture(t, 1500*time.Millisecond)
	// One header byte after the throttle interval must not extend the deadline.
	time.Sleep(1100 * time.Millisecond)
	if _, err := client.Write([]byte{0}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		var timeout net.Error
		if !errors.As(err, &timeout) || !timeout.Timeout() {
			t.Fatal("expected idle expiry", err)
		}
	case <-time.After(time.Second):
		t.Fatal("partial frame kept the slot alive")
	}
}
func TestWorkaRelayCompleteFramesRenewBothDirections(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			client, ingress, backend, result := limitedRelayFixture(t, 2*time.Second)
			time.Sleep(1100 * time.Millisecond)
			client.SetDeadline(time.Now().Add(2 * time.Second))
			if direction == "upload" {
				if err := writeRelayBytes(client, []byte{0, 1, 7}); err != nil {
					t.Fatal(err)
				}
				backend.SetReadDeadline(time.Now().Add(time.Second))
				b := make([]byte, 8)
				if n, _, err := backend.ReadFromUDP(b); err != nil || n != 1 || b[0] != 7 {
					t.Fatal("frame not delivered", n, err)
				}
			} else {
				backend.WriteToUDP([]byte{7}, ingress.LocalAddr().(*net.UDPAddr))
				b := make([]byte, 3)
				if _, err := io.ReadFull(client, b); err != nil || binary.BigEndian.Uint16(b) != 1 || b[2] != 7 {
					t.Fatal("frame not delivered", err)
				}
			}
			time.Sleep(1100 * time.Millisecond)
			select {
			case err := <-result:
				t.Fatal("valid frame did not extend idle window", err)
			default:
			}
			client.Close()
			select {
			case <-result:
			case <-time.After(time.Second):
				t.Fatal("loops did not drain")
			}
		})
	}
}

func TestWorkaRelayBufferedUpgradePreservesInputAndReplacesHTTPDeadline(t *testing.T) {
	finished := make(chan error, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := AcceptRelayUpgrade(w, r)
		if err != nil {
			finished <- err
			return
		}
		defer conn.Close()
		b := make([]byte, 5)
		_, err = io.ReadFull(conn, b)
		if err == nil {
			time.Sleep(100 * time.Millisecond)
			_, err = conn.Write(b)
		}
		finished <- err
	}))
	server.Config.ReadTimeout = 40 * time.Millisecond
	server.Config.WriteTimeout = 40 * time.Millisecond
	server.Start()
	defer server.Close()
	c, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(3 * time.Second))
	io.Copy(c, strings.NewReader("GET /relay HTTP/1.1\r\nHost: relay.test\r\nConnection: Upgrade\r\nUpgrade: udp-relay\r\nX-Worka-Relay-Framing: length-v1\r\n\r\nearly"))
	reader := bufio.NewReader(c)
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != 101 {
		t.Fatal("upgrade", err)
	}
	b := make([]byte, 5)
	if _, err := io.ReadFull(reader, b); err != nil || string(b) != "early" {
		t.Fatal("buffer/deadline regression", string(b), err)
	}
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
}
