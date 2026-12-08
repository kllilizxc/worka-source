package main

import (
	"errors"
	"net"
	"sync"
	"testing"
	"time"
)

type blockedBridgeWriter struct{ net.Conn }

func (w blockedBridgeWriter) WriteMessage(_ int, data []byte) error {
	_, err := w.Write(data)
	return err
}

func TestBridgeBlockedWriteReleasesCleanupLock(t *testing.T) {
	local, remote := net.Pipe()
	defer remote.Close()
	defer local.Close()
	var mu sync.Mutex
	entered := make(chan struct{})
	written := make(chan error, 1)
	cleaned := make(chan struct{})
	go func() {
		mu.Lock()
		close(entered)
		written <- writeBridgeMessage(blockedBridgeWriter{local}, 1, []byte("hello"))
		mu.Unlock()
	}()
	<-entered
	go func() { mu.Lock(); defer mu.Unlock(); local.Close(); close(cleaned) }()
	select {
	case err := <-written:
		var timeout net.Error
		if !errors.As(err, &timeout) || !timeout.Timeout() {
			t.Fatalf("blocked write did not time out: %v", err)
		}
	case <-time.After(bridgeWriteTimeout + 2*time.Second):
		t.Fatal("write blocked past its deadline")
	}
	select {
	case <-cleaned:
	case <-time.After(time.Second):
		t.Fatal("cleanup remained locked")
	}
}

type refusedBridgeDeadline struct{ wrote bool }

func (w *refusedBridgeDeadline) SetWriteDeadline(time.Time) error { return net.ErrClosed }
func (w *refusedBridgeDeadline) WriteMessage(int, []byte) error   { w.wrote = true; return nil }
func TestBridgeDoesNotWriteWithoutDeadline(t *testing.T) {
	writer := &refusedBridgeDeadline{}
	if err := writeBridgeMessage(writer, 1, []byte("hello")); !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	if writer.wrote {
		t.Fatal("write proceeded after deadline setup failed")
	}
}
