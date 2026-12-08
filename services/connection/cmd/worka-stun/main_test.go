package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"hash/crc32"
	"net"
	"testing"
	"time"
)

func TestBindingAddressAndFingerprint(t *testing.T) {
	request := make([]byte, 20)
	binary.BigEndian.PutUint16(request, 1)
	binary.BigEndian.PutUint32(request[4:], cookie)
	copy(request[8:], []byte("worka-test01"))
	for _, value := range []string{"192.0.2.37", "2001:db8::37"} {
		ip := net.ParseIP(value)
		if ip.To4() != nil {
			ip = ip.To4()
		}
		result := binding(request, &net.UDPAddr{IP: ip, Port: 54321})
		if len(result) != 36+len(ip) || !bytes.Equal(result[4:20], request[4:20]) || binary.BigEndian.Uint16(result) != 0x0101 {
			t.Fatalf("invalid binding response for %s", value)
		}
		if binary.BigEndian.Uint16(result[26:])^uint16(cookie>>16) != 54321 {
			t.Fatal("invalid mapped port")
		}
		for index, b := range ip {
			if result[28+index]^result[4+index] != b {
				t.Fatal("invalid mapped address")
			}
		}
		offset := len(result) - 8
		if binary.BigEndian.Uint32(result[offset+4:]) != crc32.ChecksumIEEE(result[:offset])^0x5354554e {
			t.Fatal("invalid fingerprint")
		}
	}
}

func TestUDPDiscoveryAndShutdown(t *testing.T) {
	server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, server) }()
	client, err := net.DialUDP("udp4", nil, server.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.SetDeadline(time.Now().Add(2 * time.Second))
	request := make([]byte, 20)
	binary.BigEndian.PutUint16(request, 1)
	binary.BigEndian.PutUint32(request[4:], cookie)
	copy(request[8:], []byte("worka-test01"))
	if _, err := client.Write(request); err != nil {
		t.Fatal(err)
	}
	response := make([]byte, 512)
	n, err := client.Read(response)
	if err != nil || !bytes.Equal(response[:n], binding(request, client.LocalAddr().(*net.UDPAddr))) {
		t.Fatal("discovery did not return the client's actual UDP address", err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("STUN did not close")
	}
}

func TestRejectTruncationTurnAndInvalidFingerprint(t *testing.T) {
	valid := make([]byte, 20)
	binary.BigEndian.PutUint16(valid, 1)
	binary.BigEndian.PutUint32(valid[4:], cookie)
	address := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 1000}
	turn := bytes.Clone(valid)
	binary.BigEndian.PutUint16(turn, 3)
	attribute := append(bytes.Clone(valid), []byte{0, 6, 0, 0}...)
	binary.BigEndian.PutUint16(attribute[2:], 4)
	fingerprint := append(bytes.Clone(valid), []byte{0x80, 0x28, 0, 4, 0, 0, 0, 0}...)
	binary.BigEndian.PutUint16(fingerprint[2:], 8)
	for _, request := range [][]byte{valid[:19], append(bytes.Clone(valid), 0), turn, attribute, fingerprint, make([]byte, 513)} {
		if binding(request, address) != nil {
			t.Fatal("accepted an unsupported or malformed request")
		}
	}
}
