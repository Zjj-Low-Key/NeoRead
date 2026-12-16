package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/html"
)

// Only the provider stream can submit these. Never infer a successful tool
// call, a citation or a page read from text in an assistant message.
type nativeWebActivity struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Query   string `json:"query"`
	URL     string `json:"url"`
	Sources []struct {
		Title string `json:"title"`
		URL   string `json:"url"`
	} `json:"sources"`
}

func (c *chatInput) recordNativeWeb(a *nativeWebActivity) error {
	if c == nil || !c.WebSearch || c.WebAPI.Protocol != "native" || a == nil || a.ID == "" || (a.Status != "running" && a.Status != "completed" && a.Status != "failed") {
		return generationError(ErrorPermission, "未授权或无效的 Agent 联网事件")
	}
	v := ToolActivity{ID: "native:" + a.ID, Tool: "web_search", Kind: "search", Title: "Agent 原生搜索", Target: a.Query, Status: a.Status}
	if a.URL != "" {
		v.Tool, v.Kind, v.Title, v.URL = "web_fetch", "web", "Agent 读取网页", displayWebURL(a.URL)
		if v.URL == "" {
			return generationError(ErrorPermission, "Agent 返回非公开网址")
		}
	}
	if a.Status == "completed" {
		if v.URL != "" {
			c.addWebSource(WebSource{URL: v.URL, Kind: "page"})
		}
		for _, s := range a.Sources {
			c.addWebSource(WebSource{URL: s.URL, Title: s.Title, Kind: "search"})
		}
	} else if a.Status == "failed" {
		v.Detail = "原生搜索未完成，请检查 Agent 的联网能力或切换搜索方式"
	}
	return c.recordTool(v)
}

// Check the actual destination chosen by the dialer as well as the URL. A
// second DNS response or a redirect must not turn a public read into a LAN read.
func publicPageAddr(addr string) error {
	pair, err := netip.ParseAddrPort(addr)
	ip := pair.Addr().Unmap()
	if err != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.Zone() != "" || netip.MustParsePrefix("100.64.0.0/10").Contains(ip) || netip.MustParsePrefix("0.0.0.0/8").Contains(ip) || (pair.Port() != 80 && pair.Port() != 443) {
		return errors.New("只允许读取公开网页")
	}
	return nil
}

var nativePageClient = &http.Client{
	Timeout: 30 * time.Second,
	Transport: &http.Transport{
		DialContext: (&net.Dialer{
			Timeout: 10 * time.Second,
			Control: func(_, address string, _ syscall.RawConn) error { return publicPageAddr(address) },
		}).DialContext,
		MaxResponseHeaderBytes: 1 << 20,
		IdleConnTimeout:        30 * time.Second,
	},
	CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 || via[0].URL.Scheme == "https" && r.URL.Scheme != "https" {
			return http.ErrUseLastResponse
		}
		r.Header.Del("Referer")
		return validateWebTarget(r.Context(), r.URL.String())
	},
}

// This fetch is shared by native providers, including those without a URL-only
// reader. It has no browser state, credentials, JavaScript or local file access.
func readPublicPage(ctx context.Context, target string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", target, nil)
	if err != nil {
		return nil, generationError(ErrorPermission, "无效网页地址")
	}
	req.Header.Set("Accept", "text/html, text/plain, text/markdown, application/xhtml+xml")
	res, err := nativePageClient.Do(req)
	if err != nil {
		return nil, generationError(ErrorNetwork, "无法连接公开网页")
	}
	defer res.Body.Close()
	if res.StatusCode == 404 {
		return []byte(`{"status":"unavailable","upstream_status":404}`), nil
	}
	if res.StatusCode != 200 {
		return nil, generationError(ErrorNetwork, "网页未返回正文")
	}
	const limit = 4 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(body) > limit {
		return nil, generationError(ErrorLimit, "网页过大或读取不完整")
	}
	title, text := "", ""
	typ, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	switch typ {
	case "text/plain", "text/markdown":
		text = string(body)
	case "text/html", "application/xhtml+xml":
		title, text = pageText(string(body))
	default:
		return nil, generationError(ErrorCapability, "仅支持公开 HTML 或纯文本网页")
	}
	return json.Marshal(map[string]string{"title": title, "content": strings.TrimSpace(text)})
}

func pageText(body string) (string, string) {
	z := html.NewTokenizer(strings.NewReader(body))
	var title, text strings.Builder
	skip := ""
	inTitle := false
	for {
		switch z.Next() {
		case html.ErrorToken:
			return title.String(), text.String()
		case html.StartTagToken:
			tag, _ := z.TagName()
			if skip != "" {
				continue
			}
			switch string(tag) {
			case "script", "style", "noscript", "svg", "template":
				skip = string(tag)
			case "title":
				inTitle = true
			case "br", "p", "div", "li", "tr", "h1", "h2", "h3":
				text.WriteByte('\n')
			}
		case html.EndTagToken:
			tag, _ := z.TagName()
			if string(tag) == skip {
				skip = ""
			}
			if string(tag) == "title" {
				inTitle = false
			}
		case html.TextToken:
			if skip != "" {
				continue
			}
			part := strings.Join(strings.Fields(string(z.Text())), " ")
			if part == "" {
				continue
			}
			if inTitle {
				title.WriteString(part)
			} else {
				text.WriteString(part)
				text.WriteByte(' ')
			}
		}
	}
}
