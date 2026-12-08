package main

// The edge terminates the owner's direct WebRTC link. The host authorizes every
// offer and supplies the ICE servers; the edge only carries the page session
// socket over one ordered data channel and adds no other route. A revoked
// device loses its session socket at the host, which closes the channel here.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

const (
	sessionLabel    = "worka-session-v1"
	maxOfferBytes   = 96 * 1024
	maxSDPBytes     = 64 * 1024
	maxPeers        = 8
	maxDevicePeers  = 2
	peerChunk       = 16 * 1024
	maxMessageBytes = 16 * 1024 * 1024
	// The channel must open soon after the answer, or the peer is abandoned.
	channelDeadline    = 30 * time.Second
	bridgeWriteTimeout = 5 * time.Second
	highWater          = 1024 * 1024
	lowWater           = 256 * 1024
)

type peerGrant struct {
	Device     string `json:"device"`
	ICEServers []struct {
		URLs string `json:"urls"`
	} `json:"iceServers"`
}

type edgePeers struct {
	upstream *url.URL
	host     string
	client   *http.Client
	api      *webrtc.API
	mu       sync.Mutex
	active   map[*webrtc.PeerConnection]string
	closed   bool
}

func newEdgePeers(upstream *url.URL, host string) *edgePeers {
	settings := webrtc.SettingEngine{}
	// Only the phone's data channel crosses this association.
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	settings.SetSCTPMaxReceiveBufferSize(4 * 1024 * 1024)
	return &edgePeers{
		upstream: upstream, host: host,
		client: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
			DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext, Proxy: nil}},
		api:    webrtc.NewAPI(webrtc.WithSettingEngine(settings)),
		active: map[*webrtc.PeerConnection]string{},
	}
}

// handle answers one offer, after the host has admitted the device behind it.
func (p *edgePeers) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.Header.Get("x-worka-remote-protocol") != "1" {
		http.Error(w, "Direct offer requires POST", http.StatusBadRequest)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxOfferBytes+1))
	if err != nil || len(raw) > maxOfferBytes {
		http.Error(w, "Invalid direct offer", http.StatusBadRequest)
		return
	}
	var offer struct {
		Type string `json:"type"`
		SDP  string `json:"sdp"`
	}
	if json.Unmarshal(raw, &offer) != nil || offer.Type != "offer" || !validOffer(offer.SDP) {
		http.Error(w, "Invalid direct offer", http.StatusBadRequest)
		return
	}
	grant, status := p.authorize(r)
	if status != http.StatusOK {
		http.Error(w, "Direct link refused", status)
		return
	}
	pc, err := p.open(grant)
	if err != nil {
		http.Error(w, "Direct link unavailable", http.StatusTooManyRequests)
		return
	}
	header := http.Header{}
	header.Set("Cookie", r.Header.Get("Cookie"))
	header.Set("Origin", "https://"+p.host)
	header.Set("Host", p.host)
	header.Set("x-worka-carrier", "direct")
	opened := make(chan struct{})
	var once sync.Once
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		ordered := dc.Ordered() && dc.MaxRetransmits() == nil && dc.MaxPacketLifeTime() == nil
		if dc.Label() != sessionLabel || dc.Protocol() != sessionLabel || !ordered {
			p.close(pc)
			return
		}
		once.Do(func() { close(opened) })
		p.bridge(pc, dc, header)
	})
	go func() {
		select {
		case <-opened:
		case <-time.After(channelDeadline):
			p.close(pc)
		}
	}()
	answer, err := p.answer(r.Context(), pc, offer.SDP)
	if err != nil {
		p.close(pc)
		http.Error(w, "Direct link unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "answer", "sdp": answer, "session": 1})
}

func validOffer(sdp string) bool {
	if len(sdp) == 0 || len(sdp) > maxSDPBytes {
		return false
	}
	media := 0
	for _, line := range strings.Split(sdp, "\n") {
		if strings.HasPrefix(line, "m=") {
			if !strings.HasPrefix(line, "m=application ") {
				return false
			}
			media++
		}
	}
	return media == 1
}

// authorize asks the host gateway, with the phone's own credential, whether
// this device may open a direct link now.
func (p *edgePeers) authorize(r *http.Request) (peerGrant, int) {
	var grant peerGrant
	target := *p.upstream
	target.Path = "/remote/v1/owner/peer/authorize"
	request, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target.String(), nil)
	if err != nil {
		return grant, http.StatusServiceUnavailable
	}
	request.Host = p.host
	for _, name := range []string{"Cookie", "Origin", "Sec-Fetch-Site", "x-worka-remote-protocol"} {
		if value := r.Header.Get(name); value != "" {
			request.Header.Set(name, value)
		}
	}
	response, err := p.client.Do(request)
	if err != nil {
		return grant, http.StatusServiceUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		if response.StatusCode >= 400 && response.StatusCode < 600 {
			return grant, response.StatusCode
		}
		return grant, http.StatusServiceUnavailable
	}
	if json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&grant) != nil || grant.Device == "" || len(grant.ICEServers) > 4 {
		return grant, http.StatusServiceUnavailable
	}
	for _, server := range grant.ICEServers {
		if !strings.HasPrefix(server.URLs, "stun:") || len(server.URLs) > 256 {
			return grant, http.StatusServiceUnavailable
		}
	}
	return grant, http.StatusOK
}

func (p *edgePeers) open(grant peerGrant) (*webrtc.PeerConnection, error) {
	servers := make([]webrtc.ICEServer, 0, len(grant.ICEServers))
	for _, server := range grant.ICEServers {
		servers = append(servers, webrtc.ICEServer{URLs: []string{server.URLs}})
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	device := 0
	for _, owner := range p.active {
		if owner == grant.Device {
			device++
		}
	}
	if p.closed || len(p.active) >= maxPeers || device >= maxDevicePeers {
		return nil, errors.New("direct link capacity")
	}
	pc, err := p.api.NewPeerConnection(webrtc.Configuration{ICEServers: servers})
	if err != nil {
		return nil, err
	}
	p.active[pc] = grant.Device
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			p.close(pc)
		}
	})
	return pc, nil
}

func (p *edgePeers) answer(ctx context.Context, pc *webrtc.PeerConnection, sdp string) (string, error) {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		return "", err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		return "", err
	}
	// Candidates gathered by then go in the answer; the phone needs no trickle.
	select {
	case <-gathered:
	case <-time.After(3 * time.Second):
	case <-ctx.Done():
		return "", ctx.Err()
	}
	return pc.LocalDescription().SDP, nil
}

func (p *edgePeers) close(pc *webrtc.PeerConnection) {
	p.mu.Lock()
	_, ok := p.active[pc]
	delete(p.active, pc)
	p.mu.Unlock()
	if ok {
		go pc.Close()
	}
}

func (p *edgePeers) closeAll() {
	p.mu.Lock()
	p.closed = true
	peers := make([]*webrtc.PeerConnection, 0, len(p.active))
	for pc := range p.active {
		peers = append(peers, pc)
	}
	p.active = map[*webrtc.PeerConnection]string{}
	p.mu.Unlock()
	for _, pc := range peers {
		_ = pc.Close()
	}
}

// A stuck local host must not hold the bridge mutex (and Pion's callback)
// indefinitely. Apply the same deadline to queued hello and live messages.
func writeBridgeMessage(conn interface {
	SetWriteDeadline(time.Time) error
	WriteMessage(int, []byte) error
}, kind int, data []byte) error {
	if err := conn.SetWriteDeadline(time.Now().Add(bridgeWriteTimeout)); err != nil {
		return err
	}
	return conn.WriteMessage(kind, data)
}

// bridge joins the data channel to the host's session socket. Messages are
// split into chunks with a one-byte header: 0 = more follows, 1 = last.
func (p *edgePeers) bridge(pc *webrtc.PeerConnection, dc *webrtc.DataChannel, header http.Header) {
	var (
		mu      sync.Mutex
		conn    *websocket.Conn
		partial bytes.Buffer
		// Messages the page sends before the host socket is up wait here.
		queued [][]byte
		done   = make(chan struct{})
		stop   sync.Once
	)
	finish := func() {
		stop.Do(func() {
			close(done)
			mu.Lock()
			if conn != nil {
				_ = conn.Close()
			}
			mu.Unlock()
			_ = dc.Close()
			p.close(pc)
		})
	}
	low := make(chan struct{}, 1)
	dc.SetBufferedAmountLowThreshold(lowWater)
	dc.OnBufferedAmountLow(func() {
		select {
		case low <- struct{}{}:
		default:
		}
	})
	dc.OnClose(finish)
	dc.OnError(func(error) { finish() })
	dc.OnOpen(func() {
		go func() {
			target := *p.upstream
			target.Scheme = "ws"
			target.Path = "/workbench/session"
			dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second, Proxy: nil,
				NetDialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext}
			upstream, _, err := dialer.Dial(target.String(), header)
			if err != nil {
				finish()
				return
			}
			upstream.SetReadLimit(maxMessageBytes)
			mu.Lock()
			select {
			case <-done:
				mu.Unlock()
				_ = upstream.Close()
				return
			default:
			}
			for _, text := range queued {
				if writeBridgeMessage(upstream, websocket.TextMessage, text) != nil {
					mu.Unlock()
					_ = upstream.Close()
					finish()
					return
				}
			}
			queued = nil
			conn = upstream
			mu.Unlock()
			go func() {
				defer finish()
				for {
					kind, data, err := upstream.ReadMessage()
					if err != nil {
						return
					}
					if kind != websocket.TextMessage {
						continue
					}
					for offset := 0; offset < len(data) || offset == 0; offset += peerChunk {
						end := min(offset+peerChunk, len(data))
						frame := make([]byte, 1+end-offset)
						if end == len(data) {
							frame[0] = 1
						}
						copy(frame[1:], data[offset:end])
						for dc.BufferedAmount() > highWater {
							select {
							case <-low:
							case <-done:
								return
							case <-time.After(time.Second):
							}
						}
						if dc.Send(frame) != nil {
							return
						}
						if end == len(data) {
							break
						}
					}
				}
			}()
		}()
	})
	dc.OnMessage(func(message webrtc.DataChannelMessage) {
		if message.IsString || len(message.Data) == 0 || message.Data[0] > 1 || partial.Len()+len(message.Data) > maxMessageBytes {
			finish()
			return
		}
		partial.Write(message.Data[1:])
		if message.Data[0] == 0 {
			return
		}
		text := append([]byte(nil), partial.Bytes()...)
		partial.Reset()
		mu.Lock()
		defer mu.Unlock()
		if conn == nil {
			if len(queued) >= 64 {
				go finish()
				return
			}
			queued = append(queued, text)
			return
		}
		if writeBridgeMessage(conn, websocket.TextMessage, text) != nil {
			go finish()
		}
	})
}
