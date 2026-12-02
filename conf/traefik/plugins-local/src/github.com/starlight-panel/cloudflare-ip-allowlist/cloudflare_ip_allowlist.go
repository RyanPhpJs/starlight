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
	// SourceRange accepts comma-separated allowed client IPs or CIDRs (e.g. "203.0.113.10/32,198.51.100.0/24").
	// If empty, any client IP is permitted as long as the request originates from Cloudflare.
	SourceRange string `json:"sourceRange,omitempty"`

	// CloudflareAPIURL overrides the Cloudflare IPs endpoint (default: https://api.cloudflare.com/client/v4/ips).
	CloudflareAPIURL string `json:"cloudflareApiUrl,omitempty"`

	// RefreshIntervalSeconds defines how often Cloudflare IP ranges are refreshed (default: 3600s, minimum: 60s).
	RefreshIntervalSeconds int `json:"refreshIntervalSeconds,omitempty"`

	// RejectStatusCode is the HTTP status returned when a request is denied (default: 403).
	RejectStatusCode int `json:"rejectStatusCode,omitempty"`

	// ExtraTrustedProxies optionally allows additional proxy CIDRs to be treated as Cloudflare edge IPs.
	ExtraTrustedProxies string `json:"extraTrustedProxies,omitempty"`
}

// CreateConfig creates the default plugin configuration.
func CreateConfig() *Config {
	return &Config{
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

// CloudflareIPAllowList is a Traefik middleware plugin that verifies the TCP peer
// belongs to Cloudflare's published IP ranges and then checks CF-Connecting-IP
// against the configured allowed IP/CIDR list.
type CloudflareIPAllowList struct {
	next             http.Handler
	name             string
	apiURL           string
	rejectStatusCode int
	allowAnyClient   bool
	allowedNets      []*net.IPNet
	extraProxyNets   []*net.IPNet
	httpClient       *http.Client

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

	allowedNets, allowAnyClient, err := parseAllowedRange(config.SourceRange)
	if err != nil {
		return nil, fmt.Errorf("cloudflareIpAllowList: invalid sourceRange: %w", err)
	}

	extraProxyNets, err := parseCIDRList(config.ExtraTrustedProxies)
	if err != nil {
		return nil, fmt.Errorf("cloudflareIpAllowList: invalid extraTrustedProxies: %w", err)
	}

	mw := &CloudflareIPAllowList{
		next:             next,
		name:             name,
		apiURL:           apiURL,
		rejectStatusCode: rejectCode,
		allowAnyClient:   allowAnyClient,
		allowedNets:      allowedNets,
		extraProxyNets:   extraProxyNets,
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}

	// Fetch live Cloudflare IP ranges immediately on startup.
	if err := mw.refreshCloudflareIPs(); err != nil {
		mw.mu.Lock()
		mw.lastFetchErr = err.Error()
		mw.mu.Unlock()
	}

	// Periodically refresh Cloudflare IP ranges in the background.
	go mw.backgroundRefreshLoop(ctx, time.Duration(refreshSec)*time.Second)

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
	req.Header.Set("User-Agent", "Starlight-Traefik-Cloudflare-Plugin/1.0")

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

func (m *CloudflareIPAllowList) ServeHTTP(rw http.ResponseWriter, req *http.Request) {
	// 1. Validate that the direct peer IP belongs to Cloudflare's official IP ranges.
	peerIP := extractRemoteIP(req.RemoteAddr)
	if peerIP == nil {
		http.Error(rw, "Forbidden: invalid remote address", m.rejectStatusCode)
		return
	}

	cfNets := m.getCloudflareNets()
	isCloudflare := ipInNets(peerIP, cfNets) || ipInNets(peerIP, m.extraProxyNets)
	if !isCloudflare {
		http.Error(rw, "Forbidden: request did not originate from Cloudflare", m.rejectStatusCode)
		return
	}

	// 2. Extract real client IP from CF-Connecting-IP (fallback to first X-Forwarded-For entry).
	clientIP := extractClientIP(req)

	// 3. If sourceRange is 0.0.0.0/0 (or ::/0, *, or empty), allow any IPv4/IPv6 client from Cloudflare.
	if m.allowAnyClient {
		if clientIP != nil {
			req.Header.Set("X-Real-Ip", clientIP.String())
		}
		m.next.ServeHTTP(rw, req)
		return
	}

	// 4. Otherwise strictly validate client IP against configured allowed IPs/CIDRs.
	if clientIP == nil {
		http.Error(rw, "Forbidden: missing or invalid CF-Connecting-IP header", m.rejectStatusCode)
		return
	}
	if !ipInNets(clientIP, m.allowedNets) {
		http.Error(rw, "Forbidden: client IP not allowed", m.rejectStatusCode)
		return
	}

	// Propagate verified real client IP to upstream service.
	req.Header.Set("X-Real-Ip", clientIP.String())
	m.next.ServeHTTP(rw, req)
}

func extractRemoteIP(remoteAddr string) net.IP {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	// Strip IPv6 zone identifier if present (e.g. fe80::1%eth0).
	if idx := strings.IndexByte(host, '%'); idx >= 0 {
		host = host[:idx]
	}
	host = strings.Trim(host, "[]")
	return net.ParseIP(host)
}

func extractClientIP(req *http.Request) net.IP {
	cfIP := strings.TrimSpace(req.Header.Get("CF-Connecting-IP"))
	if cfIP != "" {
		return net.ParseIP(cfIP)
	}

	xff := strings.TrimSpace(req.Header.Get("X-Forwarded-For"))
	if xff != "" {
		first := strings.TrimSpace(strings.Split(xff, ",")[0])
		if first != "" {
			return net.ParseIP(first)
		}
	}
	return nil
}

func parseAllowedRange(raw string) ([]*net.IPNet, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, true, nil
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
		allowAny = true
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
