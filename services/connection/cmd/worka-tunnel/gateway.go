package main

import (
	"net/http/httputil"
	"net/url"
)

// All public HTTP and WebSocket requests pass this rewrite. Only the local
// WebRTC bridge may label a connection direct; never forward a browser's claim.
func rewriteGatewayRequest(request *httputil.ProxyRequest, upstream *url.URL, host string) {
	request.Out.Header.Del("X-Worka-Carrier")
	request.Out.URL.Scheme = upstream.Scheme
	request.Out.URL.Host = upstream.Host
	request.Out.Host = host
}
