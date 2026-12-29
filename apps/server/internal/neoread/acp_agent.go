package neoread

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

func isACPAgent(provider string) bool { return provider == "antigravity" || provider == "omp" }
func acpAvailable() bool {
	return os.Getenv("NEOREAD_ACP_WORKER") != "" && os.Getenv("NEOREAD_ACP_DB") != "" && os.Getenv("NEOREAD_NODE") != ""
}

type acpRequest struct {
	Prompt           string   `json:"prompt,omitempty"`
	Model            string   `json:"model,omitempty"`
	Thought          string   `json:"thought,omitempty"`
	Interactive      bool     `json:"interactive,omitempty"`
	NativeSearch     bool     `json:"nativeSearch,omitempty"`
	Images           [][]byte `json:"images,omitempty"`
	PageInstructions string   `json:"pageInstructions,omitempty"`
	chat             *chatInput
}

type acpResponse struct {
	CheckVision   *acpVisionModel    `json:"checkVision"`
	VisionAnswer  *string            `json:"visionAnswer"`
	NativeWeb     *nativeWebActivity `json:"nativeWeb"`
	Models        []AgentModel       `json:"models"`
	Tool          string             `json:"tool"`
	Arguments     json.RawMessage    `json:"arguments"`
	Text          string             `json:"text"`
	Done          bool               `json:"done"`
	Error         string             `json:"error"`
	LoginRequired bool               `json:"loginRequired"`
}

func runACP(ctx context.Context, provider string, input acpRequest, onEvent func(acpResponse) error) error {
	if !acpAvailable() {
		return generationError(ErrorConfiguration, "ACP 仅在 NeoRead 桌面版可用")
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	cmd := exec.CommandContext(ctx, os.Getenv("NEOREAD_NODE"), os.Getenv("NEOREAD_ACP_WORKER"), provider, os.Getenv("NEOREAD_ACP_DB"))
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 3 * time.Second
	cmd.Stderr = io.Discard
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer stdin.Close()
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	writer := json.NewEncoder(stdin)
	if err = writer.Encode(input); err != nil {
		stop()
		_ = cmd.Wait()
		return err
	}
	if !input.Interactive {
		_ = stdin.Close()
	}
	rounds := 0
	var vision acpVisionGate
	scan := bufio.NewScanner(pipe)
	scan.Buffer(make([]byte, 16*1024), 8<<20)
	for scan.Scan() {
		var event acpResponse
		if err = json.Unmarshal(scan.Bytes(), &event); err != nil {
			break
		}
		if event.Error != "" {
			kind := ErrorUpstream
			if event.LoginRequired {
				kind = ErrorAuthentication
			}
			err = generationError(kind, event.Error)
			break
		}
		if event.CheckVision != nil || event.VisionAnswer != nil {
			if err = vision.check(input, provider, event, writer); err != nil {
				break
			}
			continue
		}
		if event.NativeWeb != nil {
			if err = input.chat.recordNativeWeb(event.NativeWeb); err != nil {
				break
			}
			continue
		}
		if event.Tool != "" {
			if !input.Interactive || rounds >= documentReadingRounds {
				err = generationError(ErrorLimit, "本轮 ACP 工具请求已超出范围")
				break
			}
			rounds++
			var result json.RawMessage
			result, err = input.chat.acpTool(ctx, event.Tool, event.Arguments)
			if err != nil {
				break
			}
			if event.Tool == "read_pdf_pages" && input.PageInstructions != "" && input.chat.Agent.canViewPages {
				err = sendACPPages(writer, input.chat.Agent, result)
			} else {
				err = writer.Encode(result)
			}
			if err != nil {
				break
			}
			continue
		}
		if event.Done {
			_ = stdin.Close()
		}
		if err = onEvent(event); err != nil {
			break
		}
	}
	if err == nil {
		err = scan.Err()
	}
	if err != nil {
		stop()
	}
	wait := cmd.Wait()
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return wait
}

type acpAdapter struct{ provider, model, thought string }

func (a acpAdapter) Stream(ctx context.Context, request GenerateRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	in := request.Input
	input := acpRequest{Model: a.model, Thought: a.thought, Images: in.images(), chat: in.Chat}
	input.Interactive = len(input.Images) > 0
	if chat := in.Chat; chat != nil && (chat.Agent != nil || chat.WebSearch) {
		prompt, err := a.readingPrompt(ctx, in)
		if err != nil {
			return GenerateResult{}, err
		}
		input.Prompt, input.Interactive = prompt, true
		if chat.Agent != nil {
			d, err := chat.server.Store.Document(chat.DocumentID)
			if err != nil {
				return GenerateResult{}, err
			}
			if d.Type == "pdf" {
				input.PageInstructions = pageReadingInstructions + `
读取原图示例：NEOREAD_TOOL {"name":"read_pdf_pages","arguments":{"pages":[1,2]}}
pages 是从 1 开始的 PDF 页码，不是图号。按需每次取 1–3 页，若 remainingPages 非空则按需续读。图片与 pageImages 顺序一致，引用时用实际返回的 [S编号]。历史文字不能代替看图。`
			}
		}
		input.NativeSearch = chat.WebSearch && chat.WebAPI.Protocol == "native"
	} else if chat != nil {
		input.Prompt = in.chatSystemPrompt(chatTools{acp: true}) + "\n\n" + in.Prompt
	} else {
		input.Prompt = in.systemPrompt() + "\n\n" + in.Prompt
	}
	var text strings.Builder
	done := false
	err := runACP(ctx, a.provider, input, func(event acpResponse) error {
		done = done || event.Done
		if event.Text == "" {
			return nil
		}
		text.WriteString(event.Text)
		return emit(ProviderEvent{Text: event.Text})
	})
	if err != nil {
		return GenerateResult{}, err
	}
	if !done || strings.TrimSpace(text.String()) == "" {
		return GenerateResult{}, generationError(ErrorUpstream, "ACP 未完成回答")
	}
	result := GenerateResult{Text: text.String(), FinishReason: "stop"}
	if in.Chat != nil && in.Chat.Agent != nil {
		return in.Chat.Agent.finishDocumentAnswer(ctx, result, emit)
	}
	return result, nil
}
