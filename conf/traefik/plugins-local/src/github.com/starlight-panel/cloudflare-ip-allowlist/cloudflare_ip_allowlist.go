package cloudflare_ip_allowlist

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const defaultCloudflareAPIURL = "https://api.cloudflare.com/client/v4/ips"

// Config holds the plugin configuration provided via Traefik labels or dynamic config.
type Config struct {
	// CloudflareEnabled explicitly enables Cloudflare edge IP validation and CF-Connecting-IP extraction.
	// Defaults to false (fail-safe): when false, CF-Connecting-IP/True-Client-IP headers are NEVER trusted
	// and are stripped before forwarding upstream; only the real TCP peer IP is evaluated.
	CloudflareEnabled bool `json:"cloudflareEnabled,omitempty"`

	// SourceRange accepts comma-separated allowed client IPs or CIDRs (e.g. "203.0.113.10/32,198.51.100.0/24").
	// When CloudflareEnabled is true and SourceRange is empty (or contains 0.0.0.0/0, ::/0, *),
	// any client IP is permitted as long as the request genuinely originates from Cloudflare.
	// When CloudflareEnabled is false, empty SourceRange is fail-closed (denies all) unless 0.0.0.0/0, ::/0, or * is set.
	SourceRange string `json:"sourceRange,omitempty"`

	// CloudflareAPIURL overrides the Cloudflare IPs endpoint (default: https://api.cloudflare.com/client/v4/ips).
	CloudflareAPIURL string `json:"cloudflareApiUrl,omitempty"`

	// RefreshIntervalSeconds defines how often Cloudflare IP ranges are refreshed (default: 3600s, minimum: 60s).
	RefreshIntervalSeconds int `json:"refreshIntervalSeconds,omitempty"`

	// RejectStatusCode is the HTTP status returned when a request is denied (default: 403).
	RejectStatusCode int `json:"rejectStatusCode,omitempty"`

	// ExtraTrustedProxies optionally specifies trusted upstream proxy CIDRs sitting strictly between
	// Cloudflare/clients and Traefik. Entries here are NEVER treated as Cloudflare itself:
	// when a request arrives from an extraTrustedProxy, X-Forwarded-For is walked right-to-left
	// peeling off only extraTrustedProxies to determine the true upstream peer IP.
	ExtraTrustedProxies string `json:"extraTrustedProxies,omitempty"`
}

// CreateConfig creates the default plugin configuration (CloudflareEnabled=false fail-safe).
func CreateConfig() *Config {
	return &Config{
		CloudflareEnabled:      false,
		SourceRange:            "",
		CloudflareAPIURL:       defaultCloudflareAPIURL,
		RefreshIntervalSeconds: 3600,
		RejectStatusCode:       http.StatusForbidden,
		ExtraTrustedProxies:    "",
	}
}

type cloudflareAPIResponse struct {
	Success bool `json:"success"`
	Result  struct {
		IPv4CIDRs []string `json:"ipv4_cidrs"`
		IPv6CIDRs []string `json:"ipv6_cidrs"`
		Etag      string   `json:"etag"`
	} `json:"result"`
}

// CloudflareIPAllowList is a Traefik middleware plugin that enforces IP allowlisting:
// - When CloudflareEnabled is false: strips untrusted CF-Connecting-IP/True-Client-IP/CF-Pseudo-IPv4
//   headers and validates ONLY the verified TCP peer IP against SourceRange.
// - When CloudflareEnabled is true: strictly verifies the TCP peer belongs to Cloudflare's
//   published IP ranges (never blindly trusting private/Docker/RootlessKit IPs) and validates
//   CF-Connecting-IP against SourceRange (never falling back to spoofable X-Forwarded-For[0]).
type CloudflareIPAllowList struct {
	next              http.Handler
	name              string
	cloudflareEnabled bool
	apiURL            string
	rejectStatusCode  int
	allowAnyClient    bool
	allowedNets       []*net.IPNet
	extraProxyNets    []*net.IPNet
	httpClient        *http.Client

	mu            sync.RWMutex
	cloudflareNet []*net.IPNet
	lastFetchErr  string
	lastUpdated   time.Time
}

// New creates a new CloudflareIPAllowList middleware instance.
func New(ctx context.Context, next http.Handler, config *Config, name string) (http.Handler, error) {
	if config == nil {
		config = CreateConfig()
	}

	apiURL := strings.TrimSpace(config.CloudflareAPIURL)
	if apiURL == "" {
		apiURL = defaultCloudflareAPIURL
	}

	rejectCode := config.RejectStatusCode
	if rejectCode < 400 || rejectCode > 599 {
		rejectCode = http.StatusForbidden
	}

	refreshSec := config.RefreshIntervalSeconds
	if refreshSec <= 0 {
		refreshSec = 3600
	} else if refreshSec < 60 {
		refreshSec = 60
	}

	allowedNets, allowAnyClient, err := parseAllowedRange(config.SourceRange, config.CloudflareEnabled)
	if err != nil {
		return nil, fmt.Errorf("cloudflareIpAllowList: invalid sourceRange: %w", err)
	}

	extraProxyNets, err := parseCIDRList(config.ExtraTrustedProxies)
	if err != nil {
		return nil, fmt.Errorf("cloudflareIpAllowList: invalid extraTrustedProxies: %w", err)
	}

	mw := &CloudflareIPAllowList{
		next:              next,
		name:              name,
		cloudflareEnabled: config.CloudflareEnabled,
		apiURL:            apiURL,
		rejectStatusCode:  rejectCode,
		allowAnyClient:    allowAnyClient,
		allowedNets:       allowedNets,
		extraProxyNets:    extraProxyNets,
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}

	if config.CloudflareEnabled {
		// Fetch live Cloudflare IP ranges immediately on startup.
		if err := mw.refreshCloudflareIPs(); err != nil {
			mw.mu.Lock()
			mw.lastFetchErr = err.Error()
			mw.mu.Unlock()
		}

		// Periodically refresh Cloudflare IP ranges in the background.
		go mw.backgroundRefreshLoop(ctx, time.Duration(refreshSec)*time.Second)
	}

	return mw, nil
}

func (m *CloudflareIPAllowList) backgroundRefreshLoop(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = m.refreshCloudflareIPs()
		}
	}
}

func (m *CloudflareIPAllowList) refreshCloudflareIPs() error {
	req, err := http.NewRequest(http.MethodGet, m.apiURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Starlight-Traefik-Cloudflare-Plugin/2.0")

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("cloudflare api returned HTTP %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}

	var parsed cloudflareAPIResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return err
	}
	if !parsed.Success {
		return fmt.Errorf("cloudflare api returned success=false")
	}

	rawCIDRs := make([]string, 0, len(parsed.Result.IPv4CIDRs)+len(parsed.Result.IPv6CIDRs))
	rawCIDRs = append(rawCIDRs, parsed.Result.IPv4CIDRs...)
	rawCIDRs = append(rawCIDRs, parsed.Result.IPv6CIDRs...)

	nets := make([]*net.IPNet, 0, len(rawCIDRs))
	for _, entry := range rawCIDRs {
		ipNet, parseErr := parseIPOrCIDR(entry)
		if parseErr == nil && ipNet != nil {
			nets = append(nets, ipNet)
		}
	}

	if len(nets) == 0 {
		return fmt.Errorf("cloudflare api returned empty CIDR list")
	}

	m.mu.Lock()
	m.cloudflareNet = nets
	m.lastUpdated = time.Now()
	m.lastFetchErr = ""
	m.mu.Unlock()
	return nil
}

func (m *CloudflareIPAllowList) getCloudflareNets() []*net.IPNet {
	m.mu.RLock()
	nets := m.cloudflareNet
	m.mu.RUnlock()

	if len(nets) == 0 {
		if err := m.refreshCloudflareIPs(); err == nil {
			m.mu.RLock()
			nets = m.cloudflareNet
			m.mu.RUnlock()
		}
	}
	return nets
}

// resolveEffectivePeerIP returns the verified peer IP connecting to Traefik.
// By default this is strictly req.RemoteAddr. Only if req.RemoteAddr belongs to an
// explicitly configured extraTrustedProxies CIDR will X-Forwarded-For be walked
// right-to-left (peeling off only extraTrustedProxies) to find the immediate upstream peer.
func (m *CloudflareIPAllowList) resolveEffectivePeerIP(req *http.Request) net.IP {
	directIP := extractRemoteIP(req.RemoteAddr)
	if directIP == nil {
		return nil
	}

	if len(m.extraProxyNets) == 0 || !ipInNets(directIP, m.extraProxyNets) {
		return directIP
	}

	xffValues := req.Header.Values("X-Forwarded-For")
	if len(xffValues) == 0 {
		return directIP
	}

	var chain []net.IP
	for _, rawVal := range xffValues {
		for _, part := range strings.Split(rawVal, ",") {
			ip := extractRemoteIP(part)
			if ip != nil {
				chain = append(chain, ip)
			}
		}
	}

	// Walk right-to-left skipping only explicitly trusted proxies.
	for i := len(chain) - 1; i >= 0; i-- {
		if !ipInNets(chain[i], m.extraProxyNets) {
			return chain[i]
		}
	}
	return directIP
}

func stripUntrustedCloudflareHeaders(req *http.Request) {
	req.Header.Del("CF-Connecting-IP")
	req.Header.Del("True-Client-IP")
	req.Header.Del("CF-Pseudo-IPv4")
}

func (m *CloudflareIPAllowList) ServeHTTP(rw http.ResponseWriter, req *http.Request) {
	peerIP := m.resolveEffectivePeerIP(req)
	if peerIP == nil {
		http.Error(rw, "Forbidden: invalid remote address", m.rejectStatusCode)
		return
	}

	// Mode 1: Cloudflare DISABLED (default).
	// NEVER trust CF-Connecting-IP or spoofed headers; strip them and validate ONLY peerIP.
	if !m.cloudflareEnabled {
		stripUntrustedCloudflareHeaders(req)

		if !m.allowAnyClient && !ipInNets(peerIP, m.allowedNets) {
			http.Error(rw, "Forbidden: client IP not allowed", m.rejectStatusCode)
			return
		}

		req.Header.Set("X-Real-Ip", peerIP.String())
		m.next.ServeHTTP(rw, req)
		return
	}

	// Mode 2: Cloudflare ENABLED.
	// Strictly verify that peerIP belongs to Cloudflare's official published IP ranges.
	// Private/loopback/Docker/RootlessKit IPs are NEVER accepted as Cloudflare (fail-closed).
	cfNets := m.getCloudflareNets()
	if len(cfNets) == 0 || !ipInNets(peerIP, cfNets) {
		http.Error(rw, "Forbidden: request did not originate from Cloudflare", m.rejectStatusCode)
		return
	}

	// Extract real client IP strictly from CF-Connecting-IP (NO fallback to spoofable X-Forwarded-For[0]).
	clientIP := extractCloudflareClientIP(req)
	if clientIP == nil {
		http.Error(rw, "Forbidden: missing or invalid CF-Connecting-IP header", m.rejectStatusCode)
		return
	}

	// If sourceRange is not wildcard (0.0.0.0/0, ::/0, *, or empty in CF mode), enforce allowlist.
	if !m.allowAnyClient && !ipInNets(clientIP, m.allowedNets) {
		http.Error(rw, "Forbidden: client IP not allowed", m.rejectStatusCode)
		return
	}

	// Propagate verified real client IP to upstream service.
	req.Header.Set("X-Real-Ip", clientIP.String())
	m.next.ServeHTTP(rw, req)
}

func extractRemoteIP(remoteAddr string) net.IP {
	host := strings.TrimSpace(remoteAddr)
	if host == "" {
		return nil
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	// Strip IPv6 zone identifier if present (e.g. fe80::1%eth0).
	if idx := strings.IndexByte(host, '%'); idx >= 0 {
		host = host[:idx]
	}
	host = strings.Trim(host, "[]")
	ip := net.ParseIP(host)
	if ip == nil {
		return nil
	}
	if v4 := ip.To4(); v4 != nil {
		return v4
	}
	return ip
}

func extractCloudflareClientIP(req *http.Request) net.IP {
	cfIP := strings.TrimSpace(req.Header.Get("CF-Connecting-IP"))
	if cfIP == "" {
		return nil
	}
	// Reject comma-separated/forged multi-value CF-Connecting-IP headers.
	if strings.Contains(cfIP, ",") {
		return nil
	}
	ip := net.ParseIP(cfIP)
	if ip == nil {
		return nil
	}
	if v4 := ip.To4(); v4 != nil {
		return v4
	}
	return ip
}

func parseAllowedRange(raw string, cloudflareEnabled bool) ([]*net.IPNet, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		// In Cloudflare mode, empty sourceRange permits any client coming through Cloudflare.
		// When Cloudflare is disabled, empty sourceRange fails closed.
		return nil, cloudflareEnabled, nil
	}
	parts := strings.Split(trimmed, ",")
	nets := make([]*net.IPNet, 0, len(parts))
	allowAny := false
	for _, p := range parts {
		item := strings.TrimSpace(p)
		if item == "" {
			continue
		}
		if item == "0.0.0.0/0" || item == "::/0" || item == "*" {
			allowAny = true
			continue
		}
		ipNet, err := parseIPOrCIDR(item)
		if err != nil {
			return nil, false, err
		}
		nets = append(nets, ipNet)
	}
	if !allowAny && len(nets) == 0 {
		return nil, cloudflareEnabled, nil
	}
	return nets, allowAny, nil
}

func parseCIDRList(raw string) ([]*net.IPNet, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	parts := strings.Split(trimmed, ",")
	nets := make([]*net.IPNet, 0, len(parts))
	for _, p := range parts {
		item := strings.TrimSpace(p)
		if item == "" {
			continue
		}
		ipNet, err := parseIPOrCIDR(item)
		if err != nil {
			return nil, err
		}
		nets = append(nets, ipNet)
	}
	return nets, nil
}

func parseIPOrCIDR(raw string) (*net.IPNet, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("empty IP/CIDR entry")
	}
	if strings.Contains(s, "/") {
		_, ipNet, err := net.ParseCIDR(s)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR %q: %w", s, err)
		}
		return ipNet, nil
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return nil, fmt.Errorf("invalid IP address %q", s)
	}
	if v4 := ip.To4(); v4 != nil {
		return &net.IPNet{IP: v4, Mask: net.CIDRMask(32, 32)}, nil
	}
	return &net.IPNet{IP: ip, Mask: net.CIDRMask(128, 128)}, nil
}

func ipInNets(ip net.IP, nets []*net.IPNet) bool {
	if ip == nil {
		return false
	}
	for _, n := range nets {
		if n != nil && n.Contains(ip) {
			return true
		}
	}
	return false
}
