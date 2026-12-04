package cloudflare_ip_allowlist

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func newMockCloudflareServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"result":{"ipv4_cidrs":["104.16.0.0/13"],"ipv6_cidrs":["2606:4700::/32"]}}`))
	}))
}

func TestCloudflareDisabledIgnoresAndStripsHeaders(t *testing.T) {
	var upstreamCF, upstreamTrueClient, upstreamRealIP string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCF = r.Header.Get("CF-Connecting-IP")
		upstreamTrueClient = r.Header.Get("True-Client-IP")
		upstreamRealIP = r.Header.Get("X-Real-Ip")
		w.WriteHeader(http.StatusOK)
	})

	cfg := CreateConfig()
	if cfg.CloudflareEnabled {
		t.Fatalf("expected CloudflareEnabled default to be false")
	}
	cfg.SourceRange = "203.0.113.10/32"

	handler, err := New(context.Background(), next, cfg, "test-cf-off")
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// 1. Attacker from non-allowed IP spoofing CF-Connecting-IP with allowed IP -> MUST BE BLOCKED (403)
	req := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req.RemoteAddr = "198.51.100.99:54321"
	req.Header.Set("CF-Connecting-IP", "203.0.113.10")
	req.Header.Set("X-Forwarded-For", "203.0.113.10")
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed CF-Connecting-IP when Cloudflare disabled, got %d", rr.Code)
	}

	// 2. Rootless Docker SNAT IP (10.0.2.100) spoofing CF-Connecting-IP -> MUST BE BLOCKED (403)
	req2 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req2.RemoteAddr = "10.0.2.100:40000"
	req2.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr2 := httptest.NewRecorder()
	handler.ServeHTTP(rr2, req2)
	if rr2.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for RootlessKit IP spoofing CF-Connecting-IP, got %d", rr2.Code)
	}

	// 3. Allowed real TCP IP sending forged CF headers -> allowed, forged headers STRIPPED, X-Real-Ip set to TCP peer
	req3 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req3.RemoteAddr = "203.0.113.10:12345"
	req3.Header.Set("CF-Connecting-IP", "1.1.1.1")
	req3.Header.Set("True-Client-IP", "2.2.2.2")
	rr3 := httptest.NewRecorder()
	handler.ServeHTTP(rr3, req3)
	if rr3.Code != http.StatusOK {
		t.Fatalf("expected 200 for allowed TCP peer, got %d", rr3.Code)
	}
	if upstreamCF != "" || upstreamTrueClient != "" {
		t.Fatalf("expected forged CF headers to be stripped, got CF=%q TrueClient=%q", upstreamCF, upstreamTrueClient)
	}
	if upstreamRealIP != "203.0.113.10" {
		t.Fatalf("expected X-Real-Ip=203.0.113.10, got %q", upstreamRealIP)
	}
}

func TestCloudflareEnabledStrictVerification(t *testing.T) {
	cfAPI := newMockCloudflareServer(t)
	defer cfAPI.Close()

	var upstreamRealIP string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamRealIP = r.Header.Get("X-Real-Ip")
		w.WriteHeader(http.StatusOK)
	})

	cfg := CreateConfig()
	cfg.CloudflareEnabled = true
	cfg.SourceRange = "203.0.113.10/32"
	cfg.CloudflareAPIURL = cfAPI.URL
	cfg.ExtraTrustedProxies = "10.10.0.1/32"

	handler, err := New(context.Background(), next, cfg, "test-cf-on")
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// 1. Direct attacker (not Cloudflare) spoofing CF-Connecting-IP -> 403
	req1 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req1.RemoteAddr = "198.51.100.99:1111"
	req1.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr1 := httptest.NewRecorder()
	handler.ServeHTTP(rr1, req1)
	if rr1.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for direct attacker, got %d", rr1.Code)
	}

	// 2. RootlessKit IP (10.0.2.100) spoofing CF-Connecting-IP -> 403 (fail-closed!)
	req2 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req2.RemoteAddr = "10.0.2.100:1111"
	req2.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr2 := httptest.NewRecorder()
	handler.ServeHTTP(rr2, req2)
	if rr2.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for private/RootlessKit IP, got %d", rr2.Code)
	}

	// 3. Real Cloudflare IP WITHOUT CF-Connecting-IP (only spoofable XFF) -> 403 (no XFF[0] fallback!)
	req3 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req3.RemoteAddr = "104.16.5.10:443"
	req3.Header.Set("X-Forwarded-For", "203.0.113.10")
	rr3 := httptest.NewRecorder()
	handler.ServeHTTP(rr3, req3)
	if rr3.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when CF-Connecting-IP missing, got %d", rr3.Code)
	}

	// 4. ExtraTrustedProxy forwarding direct non-Cloudflare attacker -> 403 (extraProxy is NOT treated as Cloudflare!)
	req4 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req4.RemoteAddr = "10.10.0.1:5000"
	req4.Header.Set("X-Forwarded-For", "104.16.5.10, 198.51.100.99")
	req4.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr4 := httptest.NewRecorder()
	handler.ServeHTTP(rr4, req4)
	if rr4.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when trusted proxy peer is not Cloudflare, got %d", rr4.Code)
	}

	// 5. ExtraTrustedProxy forwarding genuine Cloudflare IP -> 200
	req5 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req5.RemoteAddr = "10.10.0.1:5000"
	req5.Header.Set("X-Forwarded-For", "203.0.113.10, 104.16.5.10")
	req5.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr5 := httptest.NewRecorder()
	handler.ServeHTTP(rr5, req5)
	if rr5.Code != http.StatusOK {
		t.Fatalf("expected 200 for genuine Cloudflare behind trusted proxy, got %d", rr5.Code)
	}
	if upstreamRealIP != "203.0.113.10" {
		t.Fatalf("expected X-Real-Ip=203.0.113.10, got %q", upstreamRealIP)
	}

	// 6. Direct genuine Cloudflare IP with allowed client IP -> 200
	req6 := httptest.NewRequest(http.MethodGet, "http://example.com/", nil)
	req6.RemoteAddr = "104.16.5.10:443"
	req6.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rr6 := httptest.NewRecorder()
	handler.ServeHTTP(rr6, req6)
	if rr6.Code != http.StatusOK {
		t.Fatalf("expected 200 for genuine Cloudflare request, got %d", rr6.Code)
	}
}
