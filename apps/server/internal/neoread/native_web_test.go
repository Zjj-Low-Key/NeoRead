package neoread

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNativeSearchSelection(t *testing.T) {
	s := testServer(t)
	cfg := s.aiConfig()
	cfg.WebSearch = &WebSearchConfig{Provider: "native"}
	if webSearchEnabled(cfg, "codex") {
		t.Fatal("disconnected agent reserved a native search run")
	}
	cfg.piConnections = map[string]APIConnection{"codex": {}, "claude": {}}
	if !webSearchEnabled(cfg, "codex") || !webSearchEnabled(cfg, "claude") || webSearchEnabled(cfg, "api") || webSearchEnabled(cfg, "kimi") {
		t.Fatal("native search must follow the selected connection")
	}
	cfg.WebSearch = &WebSearchConfig{Provider: "off", URL: defaultSearchURL}
	if err := s.writeAIConfig(cfg); err != nil {
		t.Fatal(err)
	}
	reloaded := s.aiConfig()
	reloaded.piConnections = cfg.piConnections
	if webSearchEnabled(reloaded, "codex") {
		t.Fatal("explicit opt out lost")
	}
	cfg.WebSearch = &WebSearchConfig{Provider: "native", URL: defaultSearchURL, Key: "saved external credential"}
	c := &chatInput{WebSearch: true, WebAPI: searchAPIConnection(cfg), webTransport: webRoundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("native search reached the public or fallback chain")
		return nil, nil
	})}
	if c.WebAPI.Key != "" || c.WebAPI.URL != "" {
		t.Fatal("external credentials attached to native search")
	}
	if _, err := c.callWebTool(t.Context(), c.WebAPI, "web_search", json.RawMessage(`{"query":"query"}`)); errorKind(err) != ErrorCapability {
		t.Fatal("native mode dispatched an external search")
	}
}

func TestNativeSearchPiTurn(t *testing.T) {
	worker := filepath.Join(t.TempDir(), "native.mjs")
	script := piFixture + `
import {createInterface} from 'node:readline';
const lines = createInterface({input: process.stdin});
onRPC(lines, f => {
  const input = f.params.input;
  const tools = input.tools.map(t => t.name);
  if (!input.nativeSearch || tools.includes('web_search') || !tools.includes('web_fetch') ||
      input.prompt !== 'paper question' || JSON.stringify(input).includes('external-secret')) process.exit(1);
  writeHello(1, rpcEvent({type:'native_web',nativeWeb:{id:'n1',status:'completed',query:'paper',sources:[{url:'https://example.org/paper'}]}}) + '\n');
  writeHello(1, rpcEvent({type:'complete',text:'answer',entries:[]}) + '\n');
  process.exit(0);
});`
	if err := os.WriteFile(worker, []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_AGENT", worker)
	cfg := AIConfig{WebSearch: &WebSearchConfig{Provider: "native", Key: "external-secret"}}
	chat := &chatInput{server: testServer(t), WebSearch: true, WebAPI: searchAPIConnection(cfg)}
	result, err := streamPiChat(t.Context(), APIConnection{pi: &piConnection{Provider: "openai"}}, completionRequest{Model: "test", Tools: true}, AIInput{Chat: chat, Prompt: "paper question"}, nil)
	if err != nil || result.Text != "answer" || len(chat.WebSources) != 1 || chat.WebSources[0].URL != "https://example.org/paper" || len(chat.Tools) != 1 || chat.Tools[0].Status != "completed" {
		t.Fatalf("native Pi event or evidence lost: %v %+v %+v", err, chat.Tools, chat.WebSources)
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
