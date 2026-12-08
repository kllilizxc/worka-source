package internal

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const RelayFramingHeader = "X-Worka-Relay-Framing"
const RelayFramingV1 = "length-v1"
const MaxRelayDatagram = 4096

var errRelayFraming = errors.New("unsupported relay framing")
var errRelayLength = errors.New("invalid relay datagram length")

func checkRelayFraming(header http.Header) error {
	values := header.Values(RelayFramingHeader)
	if len(values) != 1 || values[0] != RelayFramingV1 {
		return errRelayFraming
	}
	return nil
}

func relayHeaderToken(value, token string) bool {
	for _, part := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

type bufferedRelayConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedRelayConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// UpgradeRelayClient retains bytes already read past the HTTP headers. On an
// unsuccessful negotiation it closes its input connection.
func UpgradeRelayClient(conn net.Conn, hostname string) (result net.Conn, err error) {
	defer func() {
		if err != nil {
			conn.Close()
		}
	}()
	request, err := http.NewRequest(http.MethodGet, "https://"+hostname+"/relay", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "udp-relay")
	request.Header.Set(RelayFramingHeader, RelayFramingV1)
	if err = request.Write(conn); err != nil {
		return nil, err
	}
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		response.Body.Close()
		return nil, fmt.Errorf("relay upgrade rejected (status %d)", response.StatusCode)
	}
	if !strings.EqualFold(response.Header.Get("Upgrade"), "udp-relay") ||
		!relayHeaderToken(response.Header.Get("Connection"), "Upgrade") {
		return nil, errRelayFraming
	}
	if err = checkRelayFraming(response.Header); err != nil {
		return nil, err
	}
	return &bufferedRelayConn{Conn: conn, reader: reader}, nil
}

// AcceptRelayUpgrade preserves buffered input and clears the HTTP server's
// header/body deadlines after validating the framing protocol.
func AcceptRelayUpgrade(w http.ResponseWriter, r *http.Request) (net.Conn, error) {
	if r.Method != http.MethodGet || !strings.EqualFold(r.Header.Get("Upgrade"), "udp-relay") ||
		!relayHeaderToken(r.Header.Get("Connection"), "Upgrade") {
		w.WriteHeader(http.StatusBadRequest)
		return nil, errRelayFraming
	}
	if err := checkRelayFraming(r.Header); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return nil, err
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		w.WriteHeader(http.StatusBadRequest)
		return nil, errRelayFraming
	}
	w.Header().Set("Connection", "Upgrade")
	w.Header().Set("Upgrade", "udp-relay")
	w.Header().Set(RelayFramingHeader, RelayFramingV1)
	w.WriteHeader(http.StatusSwitchingProtocols)
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return nil, err
	}
	if err = conn.SetDeadline(time.Time{}); err == nil {
		err = buffered.Flush()
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return &bufferedRelayConn{Conn: conn, reader: buffered.Reader}, nil
}

func RelayWithFraming(tcpConn net.Conn, udpConn *net.UDPConn, addr net.Addr) error {
	return relayFramed(tcpConn, udpConn, addr)
}

func writeRelayBytes(conn net.Conn, data []byte) error {
	for len(data) != 0 {
		n, err := conn.Write(data)
		if n < 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}

// Both loops belong to this lifetime. The first exit closes both sockets and
// wakes the other loop; returning confirms that neither loop is still running.
func relayFramed(tcpConn net.Conn, udpConn *net.UDPConn, addr net.Addr) error {
	done := make(chan error, 2)
	go func() {
		var header [2]byte
		var payload [MaxRelayDatagram]byte
		for {
			if _, err := io.ReadFull(tcpConn, header[:]); err != nil {
				done <- err
				return
			}
			length := int(binary.BigEndian.Uint16(header[:]))
			if length == 0 || length > len(payload) {
				done <- errRelayLength
				return
			}
			if _, err := io.ReadFull(tcpConn, payload[:length]); err != nil {
				done <- err
				return
			}
			n, err := udpConn.WriteTo(payload[:length], addr)
			if err == nil && n != length {
				err = io.ErrShortWrite
			}
			if err != nil {
				done <- err
				return
			}
		}
	}()
	go func() {
		// The extra byte detects oversized UDP datagrams instead of silently
		// treating a truncated datagram as a valid packet.
		var payload [MaxRelayDatagram + 1]byte
		var frame [MaxRelayDatagram + 2]byte
		for {
			n, err := udpConn.Read(payload[:])
			if err != nil {
				done <- err
				return
			}
			if n == 0 || n > MaxRelayDatagram {
				done <- errRelayLength
				return
			}
			binary.BigEndian.PutUint16(frame[:2], uint16(n))
			copy(frame[2:], payload[:n])
			if err = writeRelayBytes(tcpConn, frame[:n+2]); err != nil {
				done <- err
				return
			}
		}
	}()
	first := <-done
	tcpConn.Close()
	udpConn.Close()
	<-done
	return first
}
