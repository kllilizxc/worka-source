package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/ntnj/tunwg/internal"
)

func TestWorkaRelayAPIFramed(t *testing.T) {
	backend, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer backend.Close()
	t.Setenv("TUNWG_PORT", strconv.Itoa(backend.LocalAddr().(*net.UDPAddr).Port))
	server := httptest.NewServer(apiMux())
	defer server.Close()
	conn, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(time.Second))
	upgraded, e := internal.UpgradeRelayClient(conn, "relay.example.test")
	if e != nil {
		t.Fatalf("client negotiation failed: %v", e)
	}
	conn = upgraded
	var reader io.Reader = conn
	want := bytes.Repeat([]byte{0x42}, 148)
	wire := append([]byte{0, 148}, want...)
	if _, err := conn.Write(wire); err != nil {
		t.Fatal(err)
	}
	backend.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 4096)
	n, addr, err := backend.ReadFromUDP(buf)
	if err != nil || !bytes.Equal(buf[:n], want) {
		t.Fatalf("API upstream packet corrupted: %v", err)
	}
	if _, err := backend.WriteToUDP(buf[:n], addr); err != nil {
		t.Fatal(err)
	}
	header := make([]byte, 2)
	if _, err := io.ReadFull(reader, header); err != nil || int(binary.BigEndian.Uint16(header)) != len(want) {
		t.Fatal("API downstream header corrupted")
	}
	got := make([]byte, len(want))
	if _, err := io.ReadFull(reader, got); err != nil || !bytes.Equal(got, want) {
		t.Fatal("API downstream payload corrupted")
	}
	conn.Close()
}
