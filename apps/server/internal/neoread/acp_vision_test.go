package neoread

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestACPFigureDetailRequiresMatchingPageAndNumber(t *testing.T) {
	blocks := []PDFBlock{
		{Page: 2, ID: "p2-b1", Label: "chart", Image: "assets/p2-b1.png"},
		{Page: 2, Label: "figure_title", Text: "Figure 10: Comparison with Figure 1"},
		{Page: 3, ID: "p3-b1", Label: "image", Image: "assets/p3-b1.png"},
		{Page: 3, Label: "figure_title", Text: "图 1：几何关系"},
	}
	if namedFigure(blocks, 2, "1") != "" || namedFigure(blocks, 3, "1") != "p3-b1" || namedFigure(blocks, 2, "10") != "p2-b1" {
		t.Fatal("wrong detail crop for the requested page")
	}
}

func TestACPVisualEvidence(t *testing.T) {
	s, a := pageImageFixture(t, true)
	a.resetAttempt("omp")
	c := &chatInput{server: s, Agent: a}
	in := acpRequest{Model: "vision", PageInstructions: pageReadingInstructions, Interactive: true, chat: c}
	check := acpResponse{CheckVision: &acpVisionModel{Model: in.Model, Path: "/bin/omp", Version: "1"}}
	var b bytes.Buffer
	out := json.NewEncoder(&b)
	var gate acpVisionGate
	if err := gate.check(in, "omp", check, out); err != nil || a.canViewPages || gate.expected == "" || strings.Contains(b.String(), gate.expected) {
		t.Fatal("expected a blind check before releasing pages", err)
	}
	wrong := "no image"
	if err := gate.check(in, "omp", acpResponse{VisionAnswer: &wrong}, out); err == nil || a.canViewPages {
		t.Fatal("failed verification enabled images")
	}
	in.chat = &chatInput{server: s, Agent: a}
	gate = acpVisionGate{}
	if err := gate.check(in, "omp", check, out); err != nil || gate.expected == "" {
		t.Fatal("incorrectly cached failed verification", err)
	}
	answer := gate.expected
	if err := gate.check(in, "omp", acpResponse{VisionAnswer: &answer}, out); err != nil || !a.canViewPages {
		t.Fatal(err)
	}
	raw, err := in.chat.acpTool(t.Context(), "read_pdf_pages", json.RawMessage(`{"pages":[2,1,2]}`))
	if err != nil || len(resultPageImages(raw)) != 2 || len(a.Evidence) != 2 {
		t.Fatal(err, string(raw))
	}
	b.Reset()
	if err := sendACPPages(out, a, raw); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Images [][]byte
		Result json.RawMessage
	}
	if err := json.Unmarshal(b.Bytes(), &reply); err != nil || len(reply.Images) != 2 || !bytes.Equal(reply.Result, raw) {
		t.Fatal("expected separate image content and metadata", err)
	}
	for i, page := range []int{2, 1} {
		pixels, _, err := s.cachedPageImage("doc", a.corpus.Revision, page)
		if err != nil || !bytes.Equal(pixels, reply.Images[i]) || a.Evidence[i].PageImage.Page != page {
			t.Fatal("incorrect image or page order", err)
		}
	}
	trace := in.chat.toolSnapshot()
	if len(trace) != 1 || trace[0].Status != "completed" || !strings.Contains(trace[0].Target, "2、1") || strings.Contains(jsonText(a.Traces), "iVBORw0") {
		t.Fatal("trace must identify pages without embedding image data", trace)
	}
	for _, model := range []string{"vision", "other"} {
		a.resetAttempt("omp")
		gate = acpVisionGate{}
		in.chat = &chatInput{server: s, Agent: a}
		in.Model, check.CheckVision.Model = model, model
		if err := gate.check(in, "omp", check, out); err != nil || a.canViewPages != (model == "vision") {
			t.Fatal("verification must be scoped to the selected model", err)
		}
	}
}
