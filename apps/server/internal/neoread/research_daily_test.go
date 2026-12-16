package neoread

import (
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/runtimeenv"
)

func TestDesktopResearchUsesOnlyChosenVerifiedTextAgent(t *testing.T) {
	previous := runtimeenv.Default
	runtimeenv.Default = runtimeenv.New(true)
	t.Cleanup(func() { runtimeenv.Default.Stop(); runtimeenv.Default = previous })
	if err := runtimeenv.Default.Apply("network", nil); err != nil {
		t.Fatal(err)
	}
	piTestRuntime(t)
	s := testServer(t)
	upstream, calls := fakeAPI(t, func(_ int, _ apiCall) string { return `["editorial draft"]` })
	translator := "api"
	c := AIConfig{
		Primary: "claude", TranslationAgent: &translator, API: APIConnection{URL: upstream.URL + "/v1", Key: "sk-test"},
		Models: map[string]string{"api": "deepseek-flash"}, TranslationModels: map[string]string{"api": "plain"},
		ResearchModels: map[string]string{"api": "deepseek-v4-pro"},
	}
	passModels(&c, map[string]bool{"deepseek-flash": false, "deepseek-v4-pro": false, "plain": false})
	if err := s.writeAIConfig(c); err != nil {
		t.Fatal(err)
	}
	const answer = "/api/desktop-runtime/research-answer"
	const write = "/api/desktop-runtime/research-write"
	const prompt = "Use only these public paper excerpts"
	guest := httptest.NewRecorder()
	s.Handler().ServeHTTP(guest, httptest.NewRequest("POST", "http://127.0.0.1:17840"+answer, nil))
	if guest.Code != 401 {
		t.Fatalf("unauthenticated inventory = %d", guest.Code)
	}
	if got := request(t, s, "POST", write, strings.NewReader(`{"agent":"claude","prompt":"draft"}`)); got.Code != 409 || len(calls()) != 0 {
		t.Fatalf("unverified selection: %d; upstream calls %d", got.Code, len(calls()))
	}
	got := request(t, s, "POST", write, strings.NewReader(`{"agent":"api","prompt":"`+prompt+`"}`))
	if got.Code != 200 || !strings.Contains(got.Body.String(), "editorial draft") {
		t.Fatalf("selected API: %d %s", got.Code, got.Body.String())
	}
	got = request(t, s, "POST", answer, strings.NewReader(`{"agent":"api","prompt":"Explain the selected lesson step by step"}`))
	if got.Code != 200 || !strings.Contains(got.Body.String(), "editorial draft") {
		t.Fatalf("study question: %d %s", got.Code, got.Body.String())
	}
	result, err := s.taskGenerationService(s.aiConfig(), taskTranslation).Generate(t.Context(), AIInput{Prompt: "Translate the supplied text"}, false, nil)
	if err != nil || result.Provider != "api" {
		t.Fatalf("explicit translation provider = %q, error %v", result.Provider, err)
	}
	if invoked := calls(); len(invoked) != 3 || invoked[0].Model != "deepseek-v4-pro" || invoked[1].Model != "deepseek-flash" || invoked[2].Model != "plain" {
		t.Fatalf("writing, answering and translation must use independent task models: %+v", invoked)
	}
}

func TestACPProvidersStreamAndPersistPaperAndAnswerStudyQuestions(t *testing.T) {
	previous := runtimeenv.Default
	runtimeenv.Default = runtimeenv.New(true)
	t.Cleanup(func() { runtimeenv.Default.Stop(); runtimeenv.Default = previous })
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(t.TempDir(), "worker.cjs")
	if err := os.WriteFile(worker, []byte(`
require("node:readline").createInterface({input:process.stdin}).once("line", data => {
  const {prompt, model, thought, nativeSearch} = JSON.parse(data);
  const agent = process.argv[2];
  if (model !== agent + "-model" || thought !== "extra" || !prompt.includes("selected excerpt")) {
    console.log(JSON.stringify({error: "missing selection or excerpt"}));
    process.exitCode = 1;
    return;
  }
  if (nativeSearch) console.log(JSON.stringify({nativeWeb:{id:"s1",query:"paper title",status:"completed",sources:[{url:"https://example.org/paper",title:"Paper"}]}}));
  for (const text of [agent + ":", "grounded"]) console.log(JSON.stringify({text}));
  console.log(JSON.stringify({done:true}));
});
`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", node)
	t.Setenv("NEOREAD_ACP_WORKER", worker)
	t.Setenv("NEOREAD_ACP_DB", filepath.Join(t.TempDir(), "unused.sqlite"))
	s := testServer(t)
	if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at) VALUES('doc','pdf','test','',1,?,?)", now(), now()); err != nil {
		t.Fatal(err)
	}
	for _, agent := range []string{"antigravity", "omp"} {
		model := agent + "-model"
		if err := s.writeAIConfig(AIConfig{Primary: agent, Models: map[string]string{agent: model}, Efforts: map[string]map[string]string{agent: {model: "extra"}}}); err != nil {
			t.Fatal(err)
		}
		result := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"`+agent+`","prompt":"Explain","context":"selected excerpt"}`))
		if result.Code != 200 || !strings.Contains(result.Body.String(), "event: delta") || !strings.Contains(result.Body.String(), "event: done") {
			t.Fatalf("%s: %d %s", agent, result.Code, result.Body.String())
		}
		messages, err := s.Store.chatHistory("doc")
		if err != nil || len(messages) == 0 || messages[len(messages)-1].Content != agent+":grounded" || len(messages[len(messages)-1].WebSources) != 1 {
			t.Fatalf("%s: saved messages %#v, %v", agent, messages, err)
		}
		result = request(t, s, "POST", "/api/desktop-runtime/research-answer", strings.NewReader(`{"agent":"`+agent+`","prompt":"selected excerpt"}`))
		if result.Code != 200 || !strings.Contains(result.Body.String(), agent+":grounded") || !strings.Contains(result.Body.String(), "https://example.org/paper") || !strings.Contains(result.Body.String(), "web_search") {
			t.Fatalf("%s: %d %s", agent, result.Code, result.Body.String())
		}
	}
}
