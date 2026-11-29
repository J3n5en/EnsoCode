package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

func init() {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	CheckOrigin:     func(*http.Request) bool { return true },
}

type Server struct {
	store    *Store
	hub      *hub
	static   fs.FS
	desk     func() *deskBundle
	shell    sync.Map
	now      func() int64
	log      *slog.Logger
	quicPort atomic.Int32
	apns     *apnsGateway
}

func newServer(store *Store, static fs.FS, log *slog.Logger) *Server {
	if log == nil {
		log = slog.Default()
	}
	return &Server{
		store:  store,
		hub:    newHub(),
		static: static,
		desk:   sync.OnceValue(func() *deskBundle { return loadDeskBundle(static) }),
		now:    func() int64 { return time.Now().UnixMilli() },
		log:    log,
	}
}

func writeCORS(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
	h.Set("Access-Control-Allow-Headers", "content-type")
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	writeCORS(w)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeText(w http.ResponseWriter, status int, body string) {
	writeCORS(w)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		writeCORS(w)
		w.WriteHeader(http.StatusNoContent)
		return
	}

	p := r.URL.Path
	switch {
	case p == "/v1/pair/request" && r.Method == http.MethodPost:
		s.handleRequest(w, r)
	case p == "/v1/pair/claim" && r.Method == http.MethodPost:
		s.handleClaim(w, r)
	case p == "/healthz" && r.Method == http.MethodGet:
		body := map[string]any{"ok": true, "apns": s.apns != nil}
		if qp := s.quicPort.Load(); qp > 0 {
			body["quic"] = true
			body["quicPort"] = int(qp)
			body["alpn"] = quicALPN
		}
		writeJSON(w, http.StatusOK, body)
	case strings.HasPrefix(p, "/"+deskBundleDir+"/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.desk().serve(w, r, strings.TrimPrefix(p, "/"+deskBundleDir+"/"))
	default:
		if envName, token, ok := parseAPNSPath(p); ok && r.Method == http.MethodPost {
			s.handleAPNSPush(w, r, envName, token)
			return
		}
		if pairID, ok := pairIDFromPath(p); ok {
			if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
				s.handleConnect(w, r, pairID)
				return
			}
			if r.Method == http.MethodDelete {
				s.handleDelete(w, r, pairID)
				return
			}
		}
		if strings.HasPrefix(p, "/v1/") {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		s.serveStatic(w, r)
	}
}

func pairIDFromPath(p string) (string, bool) {
	const prefix = "/v1/pair/"
	if !strings.HasPrefix(p, prefix) {
		return "", false
	}
	id := strings.TrimPrefix(p, prefix)
	if id == "" || strings.Contains(id, "/") {
		return "", false
	}
	if unesc, err := pathUnescape(id); err == nil {
		return unesc, true
	}
	return id, true
}

func pathUnescape(s string) (string, error) {
	return urlPathUnescape(s)
}

func (s *Server) handleRequest(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PublicKey string `json:"publicKey"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if body.PublicKey == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing publicKey"})
		return
	}
	if !validPublicKey(body.PublicKey) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid publicKey"})
		return
	}
	pairID := pairIDFromPublicKey(body.PublicKey)
	now := s.now()
	// 顺带清理过期配对码；清理失败只记日志，不耽误本次配对
	if err := s.store.pruneExpired(now); err != nil {
		s.log.Warn("prune expired pairs", "err", err)
	}
	next, err := s.store.requestPair(pairID, body.PublicKey, now)
	if err != nil {
		s.log.Error("store request", "err", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store"})
		return
	}
	if next.Phase == pairPhaseAuthorized {
		if !canFetchCredentials(next, now) {
			writeJSON(w, http.StatusOK, map[string]any{"pairId": pairID, "state": pairPhaseAuthorized})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"pairId":     pairID,
			"state":      pairPhaseAuthorized,
			"hostToken":  next.HostToken,
			"response":   next.BoxedKey,
			"deviceName": next.DeviceName,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pairId": pairID, "state": pairPhaseRequested})
}

func (s *Server) handleClaim(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PublicKey  string `json:"publicKey"`
		BoxedKey   string `json:"boxedKey"`
		DeviceName string `json:"deviceName"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if body.PublicKey == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing publicKey"})
		return
	}
	if body.BoxedKey == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing boxedKey"})
		return
	}
	pairID := pairIDFromPublicKey(body.PublicKey)
	next, claimErr, err := s.store.claimPair(pairID, body.BoxedKey, normalizeDeviceName(body.DeviceName), s.now())
	if err != nil {
		s.log.Error("store claim", "err", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store"})
		return
	}
	if claimErr != "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": claimErr})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pairId":      pairID,
		"state":       pairPhaseAuthorized,
		"deviceToken": next.DeviceToken,
	})
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request, pairID string) {
	token := r.URL.Query().Get("token")
	ok, err := s.store.revokePair(pairID, token)
	if err != nil {
		s.log.Error("store revoke", "err", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	s.hub.revoke(pairID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request, pairID string) {
	role := r.URL.Query().Get("role")
	token := r.URL.Query().Get("token")
	if role != roleHost && role != roleGuest {
		writeText(w, http.StatusBadRequest, "bad role")
		return
	}
	st, err := s.store.get(pairID)
	if err != nil {
		s.log.Error("store get", "err", err)
		writeText(w, http.StatusInternalServerError, "store")
		return
	}
	if !tokenValid(st, role, token) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
		_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "revoked"))
		_ = conn.Close()
		return
	}

	relayEpoch := r.URL.Query().Get("relayEpoch")
	if len(relayEpoch) > 64 {
		relayEpoch = ""
	}
	sinceStr := r.URL.Query().Get("sinceRelaySeq")
	sinceSeq, sinceErr := strconv.ParseUint(sinceStr, 10, 64)
	hasSince := sinceStr != "" && sinceErr == nil

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(maxFrameBytes)
	p := newPeer(role, conn)
	go p.writePump(conn)
	s.hub.joinWithResume(pairID, role, p, relayEpoch, sinceSeq, hasSince)
	s.readPump(conn, pairID, role, p)
}

func (s *Server) readPump(conn *websocket.Conn, pairID, role string, p *peer) {
	defer func() {
		s.hub.leave(pairID, role, p.id)
		p.close(websocket.CloseGoingAway, "")
		_ = conn.Close()
	}()
	_ = conn.SetReadDeadline(time.Now().Add(wsPongWait))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(wsPongWait))
		return nil
	})
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(wsPongWait))
		if mt == websocket.TextMessage && string(data) == "ping" {
			p.trySend(frame{messageType: websocket.TextMessage, data: []byte("pong")})
			continue
		}
		if len(data) > maxFrameBytes {
			continue
		}
		s.hub.forward(pairID, role, mt, data)
	}
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeText(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeCORS(w)
	rel := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if rel == "" || rel == "." {
		rel = "index.html"
	}
	b, err := fs.ReadFile(s.static, rel)
	if err != nil && path.Ext(rel) == "" {
		// Cloudflare 等前置会把 /desk.html 规范成 /desk
		if hb, herr := fs.ReadFile(s.static, rel+".html"); herr == nil {
			b, err, rel = hb, nil, rel+".html"
		}
	}
	if err != nil {
		b, err = fs.ReadFile(s.static, "index.html")
		rel = "index.html"
		if err != nil {
			http.NotFound(w, r)
			return
		}
	}
	// 只有 assets/ 下带内容哈希；sw.js、manifest 等固定文件名必须每次校验
	if strings.HasPrefix(rel, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	ext := path.Ext(rel)
	ctype := mime.TypeByExtension(ext)
	if ctype != "" {
		w.Header().Set("Content-Type", ctype)
	}
	if !compressibleShell[ext] {
		http.ServeContent(w, r, rel, time.Time{}, bytes.NewReader(b))
		return
	}
	// 内嵌文件运行期不变：按文件缓存 ETag 与 gzip 结果；两种编码的 ETag 不同，304 不会串
	f := s.shellFile(rel, b)
	w.Header().Add("Vary", "Accept-Encoding")
	if acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("ETag", `"`+f.tag+`-gz"`)
		http.ServeContent(w, r, rel, time.Time{}, bytes.NewReader(f.gz))
		return
	}
	w.Header().Set("ETag", `"`+f.tag+`"`)
	http.ServeContent(w, r, rel, time.Time{}, bytes.NewReader(b))
}

// 页面壳里值得压缩的文本类型
var compressibleShell = map[string]bool{
	".html": true, ".js": true, ".mjs": true, ".css": true, ".json": true,
	".webmanifest": true, ".svg": true, ".txt": true,
}

type shellFile struct {
	tag string
	gz  []byte
}

func (s *Server) shellFile(rel string, data []byte) *shellFile {
	if hit, ok := s.shell.Load(rel); ok {
		return hit.(*shellFile)
	}
	sum := sha256.Sum256(data)
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = zw.Write(data)
	_ = zw.Close()
	f := &shellFile{tag: hex.EncodeToString(sum[:16]), gz: buf.Bytes()}
	actual, _ := s.shell.LoadOrStore(rel, f)
	return actual.(*shellFile)
}

// Accept-Encoding 协商：显式列出 gzip 时按它的 q，否则看 *；q=0 是拒绝
func acceptsGzip(header string) bool {
	gz, star := -1.0, -1.0
	for _, part := range strings.Split(header, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		name = strings.ToLower(strings.TrimSpace(name))
		if name != "gzip" && name != "x-gzip" && name != "*" {
			continue
		}
		q := 1.0
		for _, p := range strings.Split(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					q = parsed
				}
			}
		}
		if name == "*" {
			star = q
		} else {
			gz = max(gz, q)
		}
	}
	if gz >= 0 {
		return gz > 0
	}
	return star > 0
}

func readJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	return dec.Decode(dst)
}
