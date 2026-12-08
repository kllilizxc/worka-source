// worka-stun provides only public address discovery for the browser prototype.
// It never relays business traffic, issues credentials or requires an account.
package main

import (
	"context"
	"encoding/binary"
	"flag"
	"hash/crc32"
	"log"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"
)

const cookie uint32 = 0x2112a442

// Accept bounded RFC 8489 Binding requests only. Unrecognized comprehension-
// required attributes (authentication, TURN, etc.) are not silently accepted.
func binding(packet []byte, address *net.UDPAddr) []byte {
	if len(packet) < 20 || len(packet) > 512 || binary.BigEndian.Uint16(packet) != 0x0001 || binary.BigEndian.Uint32(packet[4:]) != cookie {
		return nil
	}
	length := int(binary.BigEndian.Uint16(packet[2:]))
	if length%4 != 0 || length+20 != len(packet) {
		return nil
	}
	for offset := 20; offset < len(packet); {
		if offset+4 > len(packet) {
			return nil
		}
		kind, size := binary.BigEndian.Uint16(packet[offset:]), int(binary.BigEndian.Uint16(packet[offset+2:]))
		end := offset + 4 + ((size + 3) & ^3)
		if end > len(packet) || kind < 0x8000 { // Public STUN discovery has no mandatory attributes.
			return nil
		}
		if kind == 0x8028 { // FINGERPRINT must be the last attribute and match.
			if size != 4 || end != len(packet) || binary.BigEndian.Uint32(packet[offset+4:]) != crc32.ChecksumIEEE(packet[:offset])^0x5354554e {
				return nil
			}
		}
		offset = end
	}
	ip, family := address.IP.To4(), byte(1)
	if ip == nil {
		ip, family = address.IP.To16(), 2
	}
	if ip == nil || address.Port < 1 || address.Port > 65535 {
		return nil
	}
	result := make([]byte, 20+4+4+len(ip)+8)
	binary.BigEndian.PutUint16(result, 0x0101)
	binary.BigEndian.PutUint16(result[2:], uint16(len(result)-20))
	copy(result[4:20], packet[4:20])
	binary.BigEndian.PutUint16(result[20:], 0x0020) // XOR-MAPPED-ADDRESS
	binary.BigEndian.PutUint16(result[22:], uint16(4+len(ip)))
	result[25] = family
	binary.BigEndian.PutUint16(result[26:], uint16(address.Port)^uint16(cookie>>16))
	for i, value := range ip {
		result[28+i] = value ^ result[4+i] // Cookie, then transaction ID for IPv6.
	}
	offset := len(result) - 8
	binary.BigEndian.PutUint16(result[offset:], 0x8028)
	binary.BigEndian.PutUint16(result[offset+2:], 4)
	binary.BigEndian.PutUint32(result[offset+4:], crc32.ChecksumIEEE(result[:offset])^0x5354554e)
	return result
}

type budget struct {
	second int64
	count  int
}

func serve(ctx context.Context, connection *net.UDPConn) error {
	defer connection.Close()
	go func() { <-ctx.Done(); connection.Close() }()
	packet := make([]byte, 513)
	clients := map[string]budget{}
	var global budget
	for {
		n, address, err := connection.ReadFromUDP(packet)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		now := time.Now().Unix()
		if global.second != now {
			global = budget{second: now}
			// Entries are retained for one second only; spoofed sources cannot
			// cause an unbounded persistent map or an unbounded cleanup scan.
			clear(clients)
		}
		if global.count >= 1000 {
			continue
		}
		global.count++
		key := address.IP.String()
		current := clients[key]
		if current.count >= 20 {
			continue
		}
		current.count++
		clients[key] = current
		if response := binding(packet[:n], address); response != nil {
			_, _ = connection.WriteToUDP(response, address)
		}
	}
}

func main() {
	listen := flag.String("listen", ":3478", "public UDP discovery address")
	flag.Parse()
	address, err := net.ResolveUDPAddr("udp", *listen)
	if err != nil {
		log.Fatal("invalid STUN address")
	}
	connection, err := net.ListenUDP("udp", address)
	if err != nil {
		log.Fatal("cannot bind STUN listener")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := serve(ctx, connection); err != nil {
		log.Fatal("STUN listener stopped")
	}
}
