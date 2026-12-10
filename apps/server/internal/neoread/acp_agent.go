package neoread

import (
	"bufio"
	"bytes"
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

type acpResponse struct {
	Models        []AgentModel `json:"models"`
	Text          string       `json:"text"`
	Done          bool         `json:"done"`
	Error         string       `json:"error"`
	LoginRequired bool         `json:"loginRequired"`
}

func runACP(ctx context.Context, provider string, input any, onEvent func(acpResponse) error) error {
	if !acpAvailable() {
		return generationError(ErrorConfiguration, "ACP 仅在 NeoRead 桌面版可用")
	}
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	cmd := exec.CommandContext(ctx, os.Getenv("NEOREAD_NODE"), os.Getenv("NEOREAD_ACP_WORKER"), provider, os.Getenv("NEOREAD_ACP_DB"))
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 3 * time.Second
	cmd.Stdin, cmd.Stderr = bytes.NewReader(body), io.Discard
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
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
	prompt := in.SystemPrompt + "\n\n" + in.Prompt
	if in.Chat != nil {
		prompt = in.Prompt
	}
	var text strings.Builder
	done := false
	err := runACP(ctx, a.provider, map[string]string{"prompt": prompt, "model": a.model, "thought": a.thought}, func(event acpResponse) error {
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
	return GenerateResult{Text: text.String(), FinishReason: "stop"}, nil
}
