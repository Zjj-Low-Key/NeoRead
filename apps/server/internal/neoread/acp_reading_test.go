package neoread

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/runtimeenv"
)

func TestACPIndexedPaper(t *testing.T) {
	s, _, layout := bookFixture(t)
	layout.Pages = 26
	block := layout.Blocks[0]
	layout.Blocks = nil
	for page := 1; page <= layout.Pages; page++ {
		block.ID, block.Page = fmt.Sprintf("p%d-b1", page), page
		block.Text = fmt.Sprintf("Original experiment number %d.", page)
		layout.Blocks = append(layout.Blocks, block)
	}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(layout)), 0600); err != nil {
		t.Fatal(err)
	}
	corpus, err := s.documentCorpus(t.Context(), "doc", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, provider := range []string{"antigravity", "omp"} {
		for _, question := range []string{"帮我看一下这里的图注", "请精读全文"} {
			c := &chatInput{server: s, DocumentID: "doc", Question: question, ReadingLocation: json.RawMessage(`{"type":"pdf","page":26}`)}
			c.Agent = &documentAgent{server: s, corpus: corpus, ctx: t.Context(), chat: c}
			prompt, err := (acpAdapter{provider: provider}).readingPrompt(t.Context(), AIInput{Chat: c, Prompt: question})
			whole := strings.Contains(question, "全文")
			if err != nil || !strings.Contains(prompt, "Original experiment number 26.") || strings.Contains(prompt, "Original experiment number 1.") != whole || strings.Contains(prompt, "web_search") {
				t.Fatalf("%s %s: wrong scope (%d passages), %v", provider, question, len(c.Agent.Evidence), err)
			}
			if whole && len(c.Agent.Evidence) != 26 {
				t.Fatal("incomplete source", len(c.Agent.Evidence))
			}
			refs, err := c.Agent.references("图注 [S26]")
			if err != nil || !strings.Contains(string(refs), `"page":26`) {
				t.Fatal(string(refs), err)
			}
			for _, name := range []string{"web_search", "read_pdf_pages", "library_read"} {
				raw, e := c.acpTool(t.Context(), name, json.RawMessage(`{}`))
				if e != nil || !strings.Contains(string(raw), "tool_not_allowed") {
					t.Fatal(name, e, string(raw))
				}
			}
		}
	}
}

func TestACPScopedHistoryDoesNotGrantWorkspaceAccess(t *testing.T) {
	s, doc := prepareConversationFixture(t)
	chat := &chatInput{server: s, Agent: doc, SessionID: "shared", DocumentID: "doc", DocumentIDs: []string{"doc"},
		WorkDirectory: "workspace", WorkPermission: workFullAccess, History: []Message{
			{Role: "user", Content: "original question", DocumentIDs: []string{"other"}},
			{Role: "assistant", Content: "private answer from another scope", DocumentID: "other"},
		}}
	doc.chat = chat
	prompt, err := (acpAdapter{provider: "omp"}).readingPrompt(t.Context(), AIInput{Chat: chat})
	if err != nil || !strings.Contains(prompt, "original question") || strings.Contains(prompt, "private answer") || strings.Contains(prompt, "工作区是默认操作位置") {
		t.Fatal("ACP replay exposed unavailable resources", err)
	}
}

func TestACPContinuationOnlyCreditsReturnedText(t *testing.T) {
	s, _, _ := bookFixture(t)
	corpus, err := s.documentCorpus(t.Context(), "doc", nil)
	if err != nil {
		t.Fatal(err)
	}
	a := &documentAgent{server: s, ctx: t.Context(), corpus: corpus, provider: "antigravity", prepared: true, sourceTokens: 1500}
	var cursor string
	for n := 0; n <= len(corpus.Passages); n++ {
		raw, err := a.call(t.Context(), "read_passage", json.RawMessage(jsonText(documentReadRequest{Full: true, Cursor: cursor})))
		var r struct {
			Truncated bool
			Cursor    string
			Items     []struct{ SourceID string }
		}
		if err != nil || json.Unmarshal(raw, &r) != nil || len(r.Items) == 0 {
			t.Fatal(err, string(raw))
		}
		if !r.Truncated {
			if n == 0 || len(a.Evidence) != len(corpus.Passages) {
				t.Fatal("bad coverage", n, len(a.Evidence))
			}
			return
		}
		if r.Cursor == cursor || r.Cursor != corpus.Passages[len(a.Evidence)].ID {
			t.Fatal("skipped or over-counted unread text", r.Cursor)
		}
		cursor = r.Cursor
	}
	t.Fatal("reader did not reach end")
}

func TestACPChatRoundTrip(t *testing.T) {
	previous := runtimeenv.Default
	runtimeenv.Default = runtimeenv.New(true)
	t.Cleanup(func() { runtimeenv.Default.Stop(); runtimeenv.Default = previous })
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(t.TempDir(), "worker.cjs")
	if err = os.WriteFile(worker, []byte(`
let turn=0;
const emit=v=>console.log(JSON.stringify(v));
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const response=JSON.parse(line);
 if(line.includes('test-search-secret'))throw Error('search credential leaked');
 switch(turn++){
 case 0: emit({tool:'search_document',arguments:{query:'COBALT-19'}});break;
 case 1: if(!response.items[0].excerpt.includes('COBALT-19'))throw Error('no search result');emit({tool:'read_passage',arguments:{blockId:response.items[0].blockId}});break;
 case 2: global.source=response.items[0].sourceId;emit({tool:'web_search',arguments:{query:'official documentation'}});break;
 case 3: if(!line.includes('Search summary'))throw Error('no web result');emit({tool:'web_fetch',arguments:{url:'https://1.1.1.1/paper'}});break;
 case 4: if(!line.includes('Public page text'))throw Error('no page');emit({text:'依据 ['+global.source+'] 与 [网页](https://1.1.1.1/paper)'});emit({done:true});break;
 }
});`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", node)
	t.Setenv("NEOREAD_ACP_WORKER", worker)
	t.Setenv("NEOREAD_ACP_DB", filepath.Join(t.TempDir(), "unused.sqlite"))
	s, _ := prepareConversationFixture(t)
	if err = s.writeAIConfig(AIConfig{Primary: "antigravity", WebSearch: &WebSearchConfig{Provider: "deepseek", URL: "https://search.example", Key: "test-search-secret"}}); err != nil {
		t.Fatal(err)
	}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = fallbackOnlyTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "search.example" || r.Header.Get("Authorization") != "Bearer test-search-secret" {
			return nil, fmt.Errorf("unexpected destination")
		}
		if strings.HasSuffix(r.URL.Path, "search") {
			return webJSON(200, `{"results":[{"title":"Official","url":"https://1.1.1.1/paper","summary":"Search summary"}]}`), nil
		}
		return webJSON(200, `{"title":"Official","content":"Public page text"}`), nil
	})
	out := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"antigravity","prompt":"查资料","context":"","webSearch":true}`))
	messages, err := s.Store.chatHistory("doc")
	if err != nil || len(messages) != 2 || !strings.Contains(out.Body.String(), "event: done") {
		t.Fatalf("%v %s", err, out.Body.String())
	}
	answer := messages[1]
	if !messages[0].WebSearch || len(answer.WebSources) != 1 || answer.WebSources[0].Text != "Public page text" || !strings.Contains(string(answer.References), "COBALT-19") || len(answer.Tools) != 4 {
		t.Fatalf("missing evidence: %+v", answer)
	}
}
