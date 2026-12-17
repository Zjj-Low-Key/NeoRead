package neoread

import (
	"encoding/json"
	"regexp"
	"strings"
)

// The ACP image capability describes the transport, not the selected model.
// Challenge the model on first visual use; never send the expected answer.
type acpVisionModel struct {
	Model    string `json:"model"`
	Path     string `json:"path"`
	Version  string `json:"version"`
	provider string
}

type acpVisionGate struct {
	model    acpVisionModel
	expected string
}

func (g *acpVisionGate) check(in acpRequest, provider string, event acpResponse, out *json.Encoder) error {
	c := in.chat
	if c == nil || c.server == nil || !in.Interactive || (in.PageInstructions == "" && len(in.Images) == 0) {
		return generationError(ErrorProtocol, "本次请求未启用图片输入")
	}
	if model := event.CheckVision; model != nil {
		if c.acpVisionRequested || in.Model != "" && model.Model != in.Model {
			return generationError(ErrorProtocol, "图片检测与所选模型不一致")
		}
		c.acpVisionRequested = true
		g.model = *model
		g.model.provider = provider
		if _, ok := c.server.acpVision.Load(g.model); !ok {
			data, expected, err := visionProbe()
			if err != nil {
				return err
			}
			g.expected = expected
			return out.Encode(acpRequest{Prompt: visionPrompt, Images: [][]byte{data}})
		}
	} else {
		if g.expected == "" || !matchesVisionProbe(*event.VisionAnswer, g.expected) {
			return generationError(ErrorCapability, "当前模型未通过图片识别检测，未发送论文图片。请切换支持图片的问答模型。")
		}
		g.expected = ""
		if g.model.Model != "" {
			c.server.acpVision.Store(g.model, true)
		}
	}
	if c.Agent != nil && in.PageInstructions != "" {
		c.Agent.canViewPages = true
	}
	return out.Encode(map[string]bool{"verified": true})
}

var figureReference = regexp.MustCompile(`(?i)(?:\bfig(?:ure)?\.?|图)\s*([0-9]+)\b`)

// A full-page raster can leave a plot legend only a few pixels high. Use the
// indexed figure immediately above its caption, never a crop from another page.
func namedFigure(blocks []PDFBlock, page int, number string) string {
	for i, b := range blocks {
		if b.Page != page || b.Image == "" || (b.Label != "chart" && b.Label != "image") {
			continue
		}
		caption := b.Caption
		if caption == "" && i+1 < len(blocks) {
			next := blocks[i+1]
			if next.Page == page && next.Label == "figure_title" {
				caption = next.Text
			}
		}
		caption = strings.TrimSpace(caption)
		if m := figureReference.FindStringSubmatch(caption); m != nil && strings.HasPrefix(caption, m[0]) && m[1] == number {
			return b.ID
		}
	}
	return ""
}

func (a *documentAgent) figureDetail(pages []documentPageImage) ([]byte, string) {
	if len(pages) == 0 || a.chat == nil {
		return nil, ""
	}
	ref := figureReference.FindStringSubmatch(a.chat.Question)
	if ref == nil {
		return nil, ""
	}
	layout, err := a.server.readLayout(a.corpus.DocumentID)
	if err != nil {
		return nil, ""
	}
	for _, page := range pages {
		blockID := namedFigure(layout.Blocks, page.Page, ref[1])
		if blockID == "" {
			continue
		}
		block, pixels, err := a.server.readBlockImage(a.corpus.DocumentID, blockID)
		if err == nil && block.Page == page.Page {
			return pixels, "最后一张为 [" + page.SourceID + "] 图 " + ref[1] + " 的高清局部图。请以局部图核对图例、颜色和标记。"
		}
	}
	return nil, ""
}

// Keep binary data out of model text, saved tool results and execution logs.
func sendACPPages(out *json.Encoder, a *documentAgent, result json.RawMessage) error {
	var images [][]byte
	pages := resultPageImages(result)
	for _, page := range pages {
		data, err := a.pageImageData(page)
		if err != nil {
			return err
		}
		images = append(images, data)
	}
	pixels, detail := a.figureDetail(pages)
	if pixels != nil {
		if err := a.check(a.ctx); err != nil {
			return err
		}
		images = append(images, pixels)
	}
	return out.Encode(struct {
		Result json.RawMessage `json:"result"`
		Images [][]byte        `json:"images,omitempty"`
		Detail string          `json:"detail,omitempty"`
	}{result, images, detail})
}
