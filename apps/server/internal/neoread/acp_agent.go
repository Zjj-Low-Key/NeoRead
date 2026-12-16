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
	Prompt       string `json:"prompt,omitempty"`
	Model        string `json:"model,omitempty"`
	Thought      string `json:"thought,omitempty"`
	Interactive  bool   `json:"interactive,omitempty"`
	NativeSearch bool   `json:"nativeSearch,omitempty"`
	chat         *chatInput
}

type acpResponse struct {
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
			if err = writer.Encode(result); err != nil {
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
	input := acpRequest{Model: a.model, Thought: a.thought, Prompt: in.SystemPrompt + "\n\n" + in.Prompt}
	if chat := in.Chat; chat != nil && (chat.Agent != nil || chat.WebSearch) {
		prompt, err := a.readingPrompt(ctx, in)
		if err != nil {
			return GenerateResult{}, err
		}
		input.Prompt, input.Interactive, input.chat = prompt, true, chat
		input.NativeSearch = chat.WebSearch && chat.WebAPI.Protocol == "native"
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
