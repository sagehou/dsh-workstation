package main

import (
	"io"
	"net/http"
	"regexp"
	"strings"
)

type browserOwner struct {
	SessionID  string `json:"sessionId"`
	Title      string `json:"title"`
	Generation string `json:"generation"`
}

type recordingStatus struct {
	Active bool   `json:"active"`
	ID     string `json:"id"`
	Error  string `json:"error"`
}

const recordingPath = "/mgmt/browser/recordings/"

var recordID = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z-[0-9a-f]{12}$`)

func (g *gateway) browserState(w http.ResponseWriter, r *http.Request) {
	if !g.browserEnabled {
		http.NotFound(w, r)
		return
	}
	if r.URL.Query().Get("format") == "html" {
		g.renderTemplate(w, r, "browser", g.browserView(r))
		return
	}
	var status browserStatus
	if err := g.provider(r.Context(), "GET", "/status", nil, &status); err != nil {
		unavailable(w)
		return
	}
	status.CSRF = csrfValue(w, r)
	writeJSON(w, status)
}

func (g *gateway) sidebarAction(w http.ResponseWriter, r *http.Request) {
	if !g.browserEnabled {
		http.NotFound(w, r)
		return
	}
	action := strings.TrimPrefix(r.URL.Path, "/_auth/control/")
	if action == "record" {
		switch r.PostForm.Get("action") {
		case "start", "stop":
			action += "/" + r.PostForm.Get("action")
		default:
			http.Error(w, "Invalid recording action", http.StatusBadRequest)
			return
		}
	}
	event := "browser_" + strings.ReplaceAll(action, "/", "_")
	if err := g.provider(r.Context(), "POST", "/"+action, strings.NewReader("{}"), nil); err != nil {
		g.failure(r, event+"_denied")
		http.Error(w, "Browser operation refused", http.StatusConflict)
		return
	}
	g.failure(r, event)
	g.browserState(w, r)
}

func (g *gateway) downloadRecording(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, recordingPath)
	if !g.browserEnabled || !recordID.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	response, err := g.providerRequest(r.Context(), "GET", "/recordings/"+id, nil)
	if err != nil {
		unavailable(w)
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Content-Disposition", "attachment; filename=\"steps-"+id+".jsonl\"")
	// Provider bounds the file size and serves completed recordings only.
	_, _ = io.Copy(w, response.Body)
}
