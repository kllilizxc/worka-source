package internal

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type relayTest struct {
	client           net.Conn
	ingress, backend *net.UDPConn
	finished         chan struct{}
	result           chan error
}

func workaRelayTest(t *testing.T, wrap func(net.Conn) net.Conn) *relayTest {
	return workaRelayFamily(t, wrap, false)
}
func workaRelayFamily(t *testing.T, wrap func(net.Conn) net.Conn, ipv6 bool) *relayTest {
	t.Helper()
	ip := net.IPv4(127, 0, 0, 1)
	network := "udp4"
	if ipv6 {
		ip = net.IPv6loopback
		network = "udp6"
	}
	client, server := net.Pipe()
	if wrap != nil {
		server = wrap(server)
	}
	ingress, err := net.ListenUDP(network, &net.UDPAddr{IP: ip})
	if err != nil {
		t.Fatal(err)
	}
	backend, err := net.ListenUDP(network, &net.UDPAddr{IP: ip})
	if err != nil {
		ingress.Close()
		t.Fatal(err)
	}
	f := &relayTest{client: client, ingress: ingress, backend: backend, finished: make(chan struct{}), result: make(chan error, 1)}
	go func() { f.result <- RelayWithFraming(server, ingress, backend.LocalAddr()); close(f.finished) }()
	t.Cleanup(func() {
		client.Close()
		ingress.Close()
		backend.Close()
		select {
		case <-f.finished:
		case <-time.After(time.Second):
			t.Error("relay loops did not drain")
		}
	})
	return f
}
func workaFrame(payload []byte) []byte {
	frame := make([]byte, len(payload)+2)
	binary.BigEndian.PutUint16(frame, uint16(len(payload)))
	copy(frame[2:], payload)
	return frame
}
func workaReadDatagram(t *testing.T, c *net.UDPConn) []byte {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(time.Second))
	p := make([]byte, MaxRelayDatagram+1)
	n, _, err := c.ReadFromUDP(p)
	if err != nil {
		t.Fatal(err)
	}
	return p[:n]
}
func workaReadFrame(t *testing.T, c net.Conn) []byte {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(time.Second))
	var header [2]byte
	if _, err := io.ReadFull(c, header[:]); err != nil {
		t.Fatal(err)
	}
	n := int(binary.BigEndian.Uint16(header[:]))
	if n < 1 || n > MaxRelayDatagram {
		t.Fatalf("bad outgoing length %d", n)
	}
	p := make([]byte, n)
	if _, err := io.ReadFull(c, p); err != nil {
		t.Fatal(err)
	}
	return p
}
func workaFinished(t *testing.T, f *relayTest) error {
	t.Helper()
	select {
	case <-f.finished:
		return <-f.result
	case <-time.After(time.Second):
		t.Fatal("close did not drain both loops")
		return nil
	}
}

func TestWorkaRelayTCPDatagramBoundaries(t *testing.T) {
	for _, mode := range []string{"coalesced", "split"} {
		t.Run(mode, func(t *testing.T) {
			f := workaRelayTest(t, nil)
			packets := [][]byte{bytes.Repeat([]byte{0x31}, 148), bytes.Repeat([]byte{0x92}, 92)}
			wire := append(workaFrame(packets[0]), workaFrame(packets[1])...)
			written := make(chan error, 1)
			go func() {
				if mode == "coalesced" {
					_, err := f.client.Write(wire)
					written <- err
					return
				}
				for _, b := range wire {
					if _, err := f.client.Write([]byte{b}); err != nil {
						written <- err
						return
					}
				}
				written <- nil
			}()
			for i, want := range packets {
				got := workaReadDatagram(t, f.backend)
				if !bytes.Equal(got, want) {
					t.Fatalf("packet %d boundary/content lost: want %d bytes, got %d", i, len(want), len(got))
				}
			}
			if err := <-written; err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestWorkaRelayBidirectionalBurst(t *testing.T) {
	f := workaRelayTest(t, nil)
	const count = 256
	packets := make([][]byte, count)
	for i := range packets {
		packets[i] = bytes.Repeat([]byte{byte(i)}, 1400)
		binary.BigEndian.PutUint32(packets[i], uint32(i))
	}
	written := make(chan error, 1)
	echoed := make(chan error, 1)
	credits := make(chan struct{}, 16)
	for i := 0; i < cap(credits); i++ {
		credits <- struct{}{}
	}
	go func() {
		for _, p := range packets {
			select {
			case <-credits:
			case <-f.finished:
				written <- net.ErrClosed
				return
			}
			if err := writeRelayBytes(f.client, workaFrame(p)); err != nil {
				written <- err
				return
			}
		}
		written <- nil
	}()
	go func() {
		buf := make([]byte, MaxRelayDatagram+1)
		seen := make([]bool, count)
		for range packets {
			f.backend.SetReadDeadline(time.Now().Add(time.Second))
			n, addr, err := f.backend.ReadFromUDP(buf)
			if err != nil {
				echoed <- err
				return
			}
			if n < 4 {
				echoed <- errors.New("upstream burst packet truncated")
				return
			}
			index := int(binary.BigEndian.Uint32(buf[:n]))
			if index >= count || seen[index] || !bytes.Equal(buf[:n], packets[index]) {
				echoed <- errors.New("upstream burst packet changed or duplicated")
				return
			}
			seen[index] = true
			if _, err = f.backend.WriteToUDP(buf[:n], addr); err != nil {
				echoed <- err
				return
			}
		}
		echoed <- nil
	}()
	seen := make([]bool, count)
	for range packets {
		got := workaReadFrame(t, f.client)
		if len(got) < 4 {
			t.Fatal("downstream burst packet truncated")
		}
		index := int(binary.BigEndian.Uint32(got))
		if index >= count || seen[index] || !bytes.Equal(got, packets[index]) {
			t.Fatalf("downstream burst packet changed or duplicated: id %d length %d", index, len(got))
		}
		seen[index] = true
		credits <- struct{}{}
	}
	if err := <-written; err != nil {
		t.Fatal(err)
	}
	if err := <-echoed; err != nil {
		t.Fatal(err)
	}
}

func TestWorkaRelayMalformedFramesDrain(t *testing.T) {
	for _, tc := range []struct {
		name string
		wire []byte
		want error
	}{
		{"zero", []byte{0, 0}, errRelayLength},
		{"oversized", []byte{0x10, 1}, errRelayLength},
		{"partial-header", []byte{0}, io.ErrUnexpectedEOF},
		{"partial-payload", []byte{0, 5, 1, 2}, io.ErrUnexpectedEOF},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := workaRelayTest(t, nil)
			go func() {
				f.client.Write(tc.wire)
				if tc.want != errRelayLength {
					f.client.Close()
				}
			}()
			if err := workaFinished(t, f); !errors.Is(err, tc.want) {
				t.Fatalf("want %v, got %v", tc.want, err)
			}
			if _, err := f.ingress.WriteToUDP([]byte{1}, f.backend.LocalAddr().(*net.UDPAddr)); !errors.Is(err, net.ErrClosed) {
				t.Fatal("UDP socket still open")
			}
		})
	}
}

type workaShortWrite struct {
	net.Conn
	entered   chan struct{}
	announced bool
}

func (c *workaShortWrite) Write(p []byte) (int, error) {
	if c.entered != nil && !c.announced {
		close(c.entered)
		c.announced = true
	}
	if len(p) > 1 {
		p = p[:1]
	}
	return c.Conn.Write(p)
}
func TestWorkaRelayPartialWrites(t *testing.T) {
	f := workaRelayTest(t, func(c net.Conn) net.Conn { return &workaShortWrite{Conn: c} })
	want := bytes.Repeat([]byte{0x57}, 1400)
	if _, err := f.backend.WriteToUDP(want, f.ingress.LocalAddr().(*net.UDPAddr)); err != nil {
		t.Fatal(err)
	}
	if got := workaReadFrame(t, f.client); !bytes.Equal(got, want) {
		t.Fatal("partial TCP writes changed frame")
	}
}
func TestWorkaRelayCloseBlockedAndOversizedUDP(t *testing.T) {
	t.Run("TCP closes during blocked write", func(t *testing.T) {
		entered := make(chan struct{})
		f := workaRelayTest(t, func(c net.Conn) net.Conn { return &workaShortWrite{Conn: c, entered: entered} })
		f.backend.WriteToUDP([]byte{1, 2, 3}, f.ingress.LocalAddr().(*net.UDPAddr))
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("write was not entered")
		}
		f.client.Close()
		workaFinished(t, f)
	})
	t.Run("UDP close wakes TCP reader", func(t *testing.T) {
		f := workaRelayTest(t, nil)
		f.ingress.Close()
		workaFinished(t, f)
	})
	t.Run("oversized UDP rejected", func(t *testing.T) {
		// WSL mirrored IPv4 drops fragmented loopback UDP; IPv6 keeps this
		// protocol-limit test independent of that kernel routing behavior.
		f := workaRelayFamily(t, nil, true)
		f.backend.WriteToUDP(make([]byte, MaxRelayDatagram+1), f.ingress.LocalAddr().(*net.UDPAddr))
		if err := workaFinished(t, f); !errors.Is(err, errRelayLength) {
			t.Fatalf("oversized UDP accepted: %v", err)
		}
	})
}

func TestWorkaRelayUpgradeClientFraming(t *testing.T) {
	for _, tc := range []struct {
		name    string
		headers string
		reject  bool
	}{
		{"new server", "X-Worka-Relay-Framing: length-v1\r\n", false},
		{"missing confirmation", "", true},
		{"unknown confirmation", "X-Worka-Relay-Framing: length-v2\r\n", true},
		{"duplicate confirmation", "X-Worka-Relay-Framing: length-v1\r\nX-Worka-Relay-Framing: length-v1\r\n", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			defer client.Close()
			done := make(chan struct{})
			go func() {
				defer close(done)
				defer server.Close()
				reader := bufio.NewReader(server)
				request, err := http.ReadRequest(reader)
				if err != nil {
					return
				}
				if request.Header.Get(RelayFramingHeader) != RelayFramingV1 {
					return
				}
				server.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: udp-relay\r\n" + tc.headers + "\r\nearly"))
			}()
			conn, err := UpgradeRelayClient(client, "relay.example.test")
			if tc.reject {
				if err == nil {
					t.Fatal("invalid confirmation accepted")
				}
			} else {
				if err != nil {
					t.Fatalf("upgrade error %v", err)
				}
				p := make([]byte, 5)
				if _, err := io.ReadFull(conn, p); err != nil || string(p) != "early" {
					t.Fatal("buffered post-upgrade bytes lost")
				}
			}
			client.Close()
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("upgrade did not close")
			}
		})
	}
}

func TestWorkaRelayUpgradeServerFramingAndBufferedInput(t *testing.T) {
	for _, tc := range []struct {
		name, framing string
		reject        bool
	}{
		{"new client", RelayFramingV1, false}, {"missing framing", "", true}, {"unknown client", "length-v2", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			complete := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(complete)
				conn, err := AcceptRelayUpgrade(w, r)
				if err != nil {
					return
				}
				defer conn.Close()
				p := make([]byte, 5)
				if _, err := io.ReadFull(conn, p); err == nil {
					conn.Write(p)
				}
			}))
			defer server.Close()
			conn, err := net.Dial("tcp", server.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(time.Second))
			header := ""
			if tc.framing != "" {
				header = RelayFramingHeader + ": " + tc.framing + "\r\n"
			}
			conn.Write([]byte("GET /relay HTTP/1.1\r\nHost: relay.example.test\r\nConnection: Upgrade\r\nUpgrade: udp-relay\r\n" + header + "\r\nearly"))
			reader := bufio.NewReader(conn)
			response, err := http.ReadResponse(reader, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.reject {
				if response.StatusCode != 400 {
					t.Fatal("unknown framing was not rejected")
				}
				response.Body.Close()
			} else {
				if response.StatusCode != 101 {
					t.Fatal("upgrade rejected")
				}
				if response.Header.Get(RelayFramingHeader) != RelayFramingV1 {
					t.Fatal("wrong confirmation")
				}
				p := make([]byte, 5)
				if _, err := io.ReadFull(reader, p); err != nil || string(p) != "early" {
					t.Fatal("server dropped buffered input")
				}
			}
			conn.Close()
			select {
			case <-complete:
			case <-time.After(time.Second):
				t.Fatal("HTTP upgrade handler leaked")
			}
		})
	}
}

func TestWorkaRelayHijackClearsHTTPDeadlines(t *testing.T) {
	finished := make(chan struct{})
	upgrade := make(chan error, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(finished)
		conn, err := AcceptRelayUpgrade(w, r)
		upgrade <- err
		if err != nil {
			return
		}
		defer conn.Close()
		p := make([]byte, 2)
		if _, err := io.ReadFull(conn, p); err == nil {
			conn.Write(p)
		}
	}))
	server.Config.ReadTimeout = 40 * time.Millisecond
	server.Config.WriteTimeout = 40 * time.Millisecond
	server.Start()
	defer server.Close()
	raw, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	conn, err := UpgradeRelayClient(raw, "relay.example.test")
	if err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	defer conn.Close()
	if err := <-upgrade; err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	conn.SetDeadline(time.Now().Add(time.Second))
	if _, err := conn.Write([]byte("ok")); err != nil {
		t.Fatal(err)
	}
	p := make([]byte, 2)
	if _, err := io.ReadFull(conn, p); err != nil || string(p) != "ok" {
		t.Fatal("HTTP deadline survived hijack")
	}
	conn.Close()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("handler leaked")
	}
}

func TestWorkaRelayClientUpgradeCancellationAndBadResponse(t *testing.T) {
	for _, kind := range []string{"cancel", "wrong upgrade", "status"} {
		t.Run(kind, func(t *testing.T) {
			client, server := net.Pipe()
			defer server.Close()
			finished := make(chan error, 1)
			go func() { _, err := UpgradeRelayClient(client, "relay.example.test"); finished <- err }()
			reader := bufio.NewReader(server)
			if _, err := http.ReadRequest(reader); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "cancel":
				client.Close()
			case "wrong upgrade":
				server.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n"))
			case "status":
				server.Write([]byte("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"))
			}
			select {
			case err := <-finished:
				if err == nil {
					t.Fatal("invalid upgrade succeeded")
				}
			case <-time.After(time.Second):
				t.Fatal("upgrade cancellation leaked")
			}
			if _, err := client.Write([]byte("x")); err == nil || strings.Contains(err.Error(), "not closed") {
				t.Fatal("failed upgrade kept socket open")
			}
		})
	}
}

func TestWorkaRelayMaximumDatagram(t *testing.T) {
	f := workaRelayFamily(t, nil, true)
	want := bytes.Repeat([]byte{0x7f}, MaxRelayDatagram)
	written := make(chan error, 1)
	go func() { written <- writeRelayBytes(f.client, workaFrame(want)) }()
	if got := workaReadDatagram(t, f.backend); !bytes.Equal(got, want) {
		t.Fatal("maximum upstream packet changed")
	}
	if err := <-written; err != nil {
		t.Fatal(err)
	}
	if _, err := f.backend.WriteToUDP(want, f.ingress.LocalAddr().(*net.UDPAddr)); err != nil {
		t.Fatal(err)
	}
	if got := workaReadFrame(t, f.client); !bytes.Equal(got, want) {
		t.Fatal("maximum downstream packet changed")
	}
}
