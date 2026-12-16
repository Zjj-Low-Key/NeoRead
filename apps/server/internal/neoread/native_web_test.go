package neoread

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestNativeSearchSelection(t *testing.T) {
	s := testServer(t)
	cfg := s.aiConfig()
	if webSearchEnabled(cfg, "codex") {
		t.Fatal("disconnected agent reserved a native search run")
	}
	cfg.piConnections = map[string]APIConnection{"codex": {}, "claude": {}}
	if !webSearchEnabled(cfg, "codex") || !webSearchEnabled(cfg, "claude") || webSearchEnabled(cfg, "api") || webSearchEnabled(cfg, "kimi") {
		t.Fatal("native search must follow the selected connection")
	}
	cfg.WebSearch = &WebSearchConfig{Provider: "", URL: defaultSearchURL}
	if err := s.writeAIConfig(cfg); err != nil {
		t.Fatal(err)
	}
	reloaded := s.aiConfig()
	reloaded.piConnections = cfg.piConnections
	if webSearchEnabled(reloaded, "codex") {
		t.Fatal("explicit opt out lost")
	}
	cfg.WebSearch = &WebSearchConfig{Provider: "native", URL: defaultSearchURL, Key: "saved external credential"}
	c := &chatInput{WebSearch: true, WebAPI: searchAPIConnection(cfg)}
	if c.WebAPI.Key != "" || c.WebAPI.URL != "" {
		t.Fatal("external credentials attached to native search")
	}
	if _, err := c.webRequest(t.Context(), c.WebAPI, "search", "query"); errorKind(err) != ErrorCapability {
		t.Fatal("native mode dispatched an external search")
	}
}

func TestNativeSearchEvents(t *testing.T) {
	c := &chatInput{WebAPI: APIConnection{Protocol: "native"}}
	e := &nativeWebActivity{ID: "a", Status: "running", Query: "paper"}
	if c.recordNativeWeb(e) == nil || len(c.Tools) != 0 {
		t.Fatal("disabled event accepted")
	}
	c.WebSearch = true
	if err := c.recordNativeWeb(e); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"id":"a","status":"completed","sources":[{"url":"https://example.org/p?key=secret","title":"Result"},{"url":"file:///private"}]}`), &e); err != nil {
		t.Fatal(err)
	}
	if err := c.recordNativeWeb(e); err != nil {
		t.Fatal(err)
	}
	if len(c.Tools) != 1 || c.Tools[0].Status != "completed" || len(c.WebSources) != 1 || c.WebSources[0].URL != "https://example.org/p" || c.WebSources[0].Kind != "search" {
		t.Fatal("incorrect search evidence", c.Tools, c.WebSources)
	}
	e = &nativeWebActivity{ID: "b", URL: "https://example.org/p", Status: "failed"}
	if c.recordNativeWeb(e) != nil || c.WebSources[0].Kind != "search" {
		t.Fatal("failed read promoted summary to page")
	}
}

func TestNativeWebPublicRead(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:80", "[::1]:443", "[::ffff:192.168.1.1]:80", "169.254.169.254:80", "100.64.0.1:443", "0.0.0.0:80", "1.1.1.1:22"} {
		if publicPageAddr(addr) == nil {
			t.Fatal("allowed", addr)
		}
	}
	if publicPageAddr("1.1.1.1:443") != nil {
		t.Fatal("public HTTPS rejected")
	}
	title, text := pageText(`<title>Paper</title><style>hidden</style><p>Public <strong>text</strong></p><script>no</script>`)
	if title != "Paper" || strings.TrimSpace(text) != "Public text" {
		t.Fatal(title, text)
	}
}
