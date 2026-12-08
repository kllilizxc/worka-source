package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

type fakeHost struct {
	server  *httptest.Server
	headers chan http.Header
	echoes  chan string
}

func newFakeHost(t *testing.T, big string) *fakeHost {
	host := &fakeHost{headers: make(chan http.Header, 4), echoes: make(chan string, 4)}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	host.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/remote/v1/owner/peer/authorize":
			if r.Header.Get("Cookie") != "__Host-worka_owner=device-token" || r.Host != "owner.example" {
				http.Error(w, "no", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"device": "phone", "iceServers": []any{}})
		case "/workbench/session":
			headers := r.Header.Clone()
			headers.Set("Host", r.Host)
			host.headers <- headers
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				_, data, err := conn.ReadMessage()
				if err != nil {
					return
				}
				host.echoes <- string(data)
				if err := conn.WriteMessage(websocket.TextMessage, []byte(big)); err != nil {
					return
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(host.server.Close)
	return host
}

func offer(t *testing.T, pc *webrtc.PeerConnection) string {
	t.Helper()
	description, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(description); err != nil {
		t.Fatal(err)
	}
	<-gathered
	raw, _ := json.Marshal(map[string]string{"type": "offer", "sdp": pc.LocalDescription().SDP})
	return string(raw)
}

func post(peers *edgePeers, body, cookie string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "https://owner.example/remote/v1/owner/peer", strings.NewReader(body))
	request.Header.Set("x-worka-remote-protocol", "1")
	request.Header.Set("Cookie", cookie)
	request.Header.Set("Origin", "https://owner.example")
	recorder := httptest.NewRecorder()
	peers.handle(recorder, request)
	return recorder
}

func frames(text string) [][]byte {
	var out [][]byte
	data := []byte(text)
	for offset := 0; ; offset += peerChunk {
		end := min(offset+peerChunk, len(data))
		frame := append([]byte{0}, data[offset:end]...)
		if end == len(data) {
			frame[0] = 1
			return append(out, frame)
		}
		out = append(out, frame)
	}
}

func TestDirectLinkCarriesTheSessionSocket(t *testing.T) {
	big := strings.Repeat("resource frame ", 20_000)
	host := newFakeHost(t, big)
	upstream, _ := url.Parse(host.server.URL)
	peers := newEdgePeers(upstream, "owner.example")
	defer peers.closeAll()

	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	peers.api = webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	phone, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer phone.Close()
	ordered := true
	protocol := sessionLabel
	channel, err := phone.CreateDataChannel(sessionLabel, &webrtc.DataChannelInit{Ordered: &ordered, Protocol: &protocol})
	if err != nil {
		t.Fatal(err)
	}
	received := make(chan string, 4)
	var partial bytes.Buffer
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		partial.Write(message.Data[1:])
		if message.Data[0] == 1 {
			received <- partial.String()
			partial.Reset()
		}
	})
	hello := `{"t":"hello","v":1,"channel":"page"}` + strings.Repeat(" ", 40_000)
	channel.OnOpen(func() {
		for _, frame := range frames(hello) {
			if err := channel.Send(frame); err != nil {
				t.Error(err)
			}
		}
	})

	response := post(peers, offer(t, phone), "__Host-worka_owner=device-token")
	if response.Code != http.StatusOK {
		t.Fatalf("answer status %d: %s", response.Code, response.Body.String())
	}
	var answer struct {
		Type    string `json:"type"`
		SDP     string `json:"sdp"`
		Session int    `json:"session"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &answer); err != nil || answer.Type != "answer" || answer.Session != 1 {
		t.Fatalf("bad answer %s", response.Body.String())
	}
	if err := phone.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}); err != nil {
		t.Fatal(err)
	}

	select {
	case headers := <-host.headers:
		if headers.Get("X-Worka-Carrier") != "direct" || headers.Get("Cookie") != "__Host-worka_owner=device-token" ||
			headers.Get("Origin") != "https://owner.example" || headers.Get("Host") != "owner.example" {
			t.Fatalf("session socket headers %v", headers)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("edge never opened the session socket")
	}
	select {
	case text := <-host.echoes:
		if text != hello {
			t.Fatalf("host received %d bytes, want %d", len(text), len(hello))
		}
	case <-time.After(10 * time.Second):
		t.Fatal("hello never reached the host")
	}
	select {
	case text := <-received:
		if text != big {
			t.Fatalf("phone received %d bytes, want %d", len(text), len(big))
		}
	case <-time.After(10 * time.Second):
		t.Fatal("host message never reached the phone")
	}
}

func TestDirectLinkRefusals(t *testing.T) {
	host := newFakeHost(t, "")
	upstream, _ := url.Parse(host.server.URL)
	peers := newEdgePeers(upstream, "owner.example")
	defer peers.closeAll()
	phone, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer phone.Close()
	if _, err := phone.CreateDataChannel(sessionLabel, nil); err != nil {
		t.Fatal(err)
	}
	body := offer(t, phone)
	if code := post(peers, body, "__Host-worka_owner=revoked").Code; code != http.StatusUnauthorized {
		t.Fatalf("revoked device got %d", code)
	}
	if code := post(peers, `{"type":"offer","sdp":"v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96\n"}`, "__Host-worka_owner=device-token").Code; code != http.StatusBadRequest {
		t.Fatalf("media offer got %d", code)
	}
	if len(peers.active) != 0 {
		t.Fatalf("refused offers left %d peers", len(peers.active))
	}
}
