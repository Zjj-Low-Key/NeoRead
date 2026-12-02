package neoread

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const workspaceOffline = "无法连接官方文库。请打开 NeoRead，工作台不会改用其他书库。"

type sharedWorkspace struct {
	directory string
	transport *http.Transport
	file      string
	mu        sync.Mutex
	state     workspaceState
	lastOwner map[string]any // processing settings last shown to this renderer
}

// NewSharedWorkspace serves fork assets, not a second Store. The only file read
// from the official library is its owner-only, atomically replaced discovery file.
func NewSharedWorkspace(ctx context.Context, directory, profile, web, token string) (http.Handler, error) {
	dir, err := filepath.EvalSymlinks(directory)
	if err != nil {
		return nil, err
	}
	profile, err = filepath.EvalSymlinks(profile)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(dir) || !filepath.IsAbs(profile) || containsPath(dir, profile) || containsPath(profile, dir) || web == "" || token == "" {
		return nil, errors.New("工作台配置必须与官方文库分开")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil // neither credentials nor paper bytes may go through a proxy
	s := &sharedWorkspace{directory: dir, transport: transport, file: filepath.Join(profile, fmt.Sprintf("workspace-%x.json", sha256.Sum256([]byte(dir))))}
	if err := s.load(); err != nil {
		return nil, err
	}
	// Launch Services may still be starting the owner. Only probe a read-only API.
	for delay := 100 * time.Millisecond; ; delay = min(delay*2, time.Second) {
		var revision struct {
			Revision *int `json:"revision"`
		}
		if s.ownerJSON(ctx, "GET", "/api/connector/revision", nil, &revision) == nil && revision.Revision != nil {
			break
		}
		select {
		case <-ctx.Done():
			return nil, errors.New(workspaceOffline)
		case <-time.After(delay):
		}
	}
	mux := http.NewServeMux()
	mux.Handle("/", webAssets(web))
	mux.HandleFunc("/api/", s.forward)
	mux.HandleFunc("/api/desktop-runtime/", func(w http.ResponseWriter, r *http.Request) {
		fail(w, 409, "请在官方 NeoRead 中设置运行环境")
	})
	mux.HandleFunc("GET /api/settings", s.readerSettings)
	mux.HandleFunc("PUT /api/settings", s.readerSettings)
	mux.HandleFunc("GET /api/preferences/guide", s.workspaceGuide)
	mux.HandleFunc("PUT /api/preferences/guide", s.workspaceGuide)
	mux.HandleFunc("GET /api/libraries/papers/tag-catalog", s.workspaceTags)
	mux.HandleFunc("POST /api/libraries/papers/tag-catalog", s.workspaceTags)
	mux.HandleFunc("POST /api/libraries/papers/tags", s.changeWorkspaceTag)
	mux.HandleFunc("GET /pub/{cap}/{id}/{resource...}", func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.PathValue("cap")), []byte(token)) != 1 {
			fail(w, 403, "无效的文档访问凭据")
			return
		}
		s.forward(w, r)
	})
	return localRequests(token, false, mux), nil
}

// Re-read the discovery on each request: the owner rotates its port and token
// every launch. Never replay a mutation, even on a broken connection.
func (s *sharedWorkspace) owner() (*url.URL, string, error) {
	f, err := os.Open(filepath.Join(s.directory, DiscoveryFile))
	if err != nil {
		return nil, "", errors.New(workspaceOffline)
	}
	defer f.Close()
	info, err := f.Stat()
	var d Discovery
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 || json.NewDecoder(io.LimitReader(f, 4096)).Decode(&d) != nil || d.Token == "" || len(d.Token) > 256 || strings.ContainsAny(d.Token, " \t\r\n/?#%") {
		return nil, "", errors.New("官方文库连接文件无效或权限不是私有")
	}
	u, err := url.Parse(d.URL)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return nil, "", errors.New("官方文库地址必须是本机回环端口")
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	if err != nil || port == 0 {
		return nil, "", errors.New("官方文库端口无效")
	}
	return u, d.Token, nil
}

func (s *sharedWorkspace) forward(w http.ResponseWriter, r *http.Request) {
	owner, credential, err := s.owner()
	if err != nil || owner.Host == r.Host {
		fail(w, 503, workspaceOffline)
		return
	}
	proxy := httputil.ReverseProxy{
		Transport: s.transport,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(owner)
			p.Out.Host = owner.Host
			for _, key := range []string{"Origin", "Referer", "Cookie", "Authorization"} {
				p.Out.Header.Del(key)
			}
			if strings.HasPrefix(r.URL.Path, "/pub/") {
				// Replace the capability only, leaving encoded document resource paths intact.
				_, resource, _ := strings.Cut(strings.TrimPrefix(r.URL.EscapedPath(), "/pub/"), "/")
				p.Out.URL.RawPath = "/pub/" + url.PathEscape(credential) + "/" + resource
				p.Out.URL.Path, _ = url.PathUnescape(p.Out.URL.RawPath)
			} else if r.URL.Path != "/api/health" {
				p.Out.Header.Set("Authorization", "Bearer "+credential)
			}
		},
		ModifyResponse: func(res *http.Response) error {
			if res.StatusCode >= 300 && res.StatusCode < 400 && res.StatusCode != 304 {
				return errors.New("unexpected owner redirect")
			}
			res.Header.Del("Set-Cookie")
			res.Header.Del("Location")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { fail(w, 503, workspaceOffline) },
	}
	proxy.ServeHTTP(w, r) // stream PDF byte ranges, uploads and SSE, not whole files in memory
}

// Small fixed JSON endpoints only; RoundTrip does not follow redirects.
func (s *sharedWorkspace) ownerJSON(ctx context.Context, method, path string, body, out any) error {
	owner, token, err := s.owner()
	if err != nil {
		return err
	}
	var payload io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(b)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, owner.String()+path, payload)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := s.transport.RoundTrip(req)
	if err != nil {
		return errors.New(workspaceOffline)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var detail struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&detail)
		if detail.Error == "" {
			detail.Error = fmt.Sprintf("官方文库返回 HTTP %d", res.StatusCode)
		}
		return workspaceAPIError{res.StatusCode, detail.Error}
	}
	return json.NewDecoder(res.Body).Decode(out)
}

type workspaceAPIError struct {
	status  int
	message string
}

func (e workspaceAPIError) Error() string { return e.message }
func workspaceFailure(w http.ResponseWriter, err error) {
	var api workspaceAPIError
	if errors.As(err, &api) && api.status >= 400 && api.status < 600 {
		fail(w, api.status, api.message)
		return
	}
	fail(w, 503, err.Error())
}
