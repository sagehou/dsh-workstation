package main

import (
	"bytes"
	_ "embed"
	"fmt"
	"html/template"
	"log/slog"
	"net/http"
	"time"
)

//go:embed pages.html
var pages string

//go:embed passkey.js
var passkeyJS []byte

//go:embed ui.js
var uiJS []byte

//go:embed theme.js
var themeJS []byte

//go:embed style.css
var styleCSS []byte

//go:embed browser-pane.css
var browserPaneCSS []byte

type namedKey struct{ ID, Label string }
type auditEvent struct {
	At    int64
	Event string
}
type page struct {
	View, Title, CSRF, Next    string
	Error, ErrorDetail, Notice string
	Key, Challenge, BackupID   string
	TargetVersion              string
	Status                     int
	Recent, BrowserEnabled     bool
	Codes                      []string
	Keys                       []namedKey
	Sessions                   []session
	Events                     []auditEvent
	Control                    browserStatus
	Recordings                 []string
	ProviderOK                 bool
	Runtime                    runtimeState
	ManagedUpgrade             bool
	Upgrade                    *upgradeStatus
	Backups                    []backupEntry
	Restore                    *restoreStatus
	Components                 components
	Versions                   availableVersions
}

const displayTime = "2006-01-02 15:04 UTC"

var componentLabels = map[string]string{
	"node": "Node.js", "git": "Git", "python": "Python", "os": "系统", "arch": "架构", "runtime-image": "Runtime 镜像",
}

var auditLabels = map[string]string{
	"account_created": "初始化管理员", "account_enable": "启用账户", "account_disable": "停用账户",
	"login_totp": "动态验证码登录", "login_passkey": "Passkey 登录", "login_recovery": "恢复码登录",
	"password_failed": "登录验证失败", "login_totp_failed": "动态验证码验证失败", "login_recovery_failed": "恢复码验证失败",
	"passkey_failed": "Passkey 登录失败", "stepup": "重新验证身份", "stepup_failed": "重新验证身份失败",
	"password_changed": "修改密码", "passkey_added": "添加 Passkey", "passkey_removed": "移除 Passkey",
	"totp_changed": "更换动态验证器", "recovery_regenerated": "重新生成恢复码",
	"session_revoked": "撤销会话", "sessions_revoked": "撤销全部会话",
	"runtime_backup": "创建备份", "runtime_backup_failed": "创建备份失败", "runtime_backup_denied": "创建备份被拒绝",
	"runtime_verify": "校验备份", "runtime_verify_failed": "备份校验失败", "runtime_verify_denied": "备份校验被拒绝",
	"runtime_restore": "发起 DSH 数据恢复", "runtime_restore_denied": "DSH 数据恢复未受理",
	"runtime_upgrade": "发起 DSH 升级", "runtime_upgrade_denied": "DSH 升级未受理",
	"runtime_provision": "安装并启用 DSH", "runtime_provision_failed": "安装并启用 DSH 失败", "runtime_provision_denied": "安装并启用 DSH 被拒绝",
	"browser_takeover": "接管浏览器", "browser_grant": "移交浏览器控制权", "browser_release": "允许 Agent 控制浏览器",
	"browser_record_start": "开始录制浏览器步骤", "browser_record_stop": "停止录制浏览器步骤",
	"browser_record_denied": "录制操作被拒绝",
}

func displayLabel(labels map[string]string, key string) string {
	if text := labels[key]; text != "" {
		return text
	}
	return key
}

func fileSize(bytes int64) string {
	switch {
	case bytes >= 1<<30:
		return fmt.Sprintf("%.1f GiB", float64(bytes)/(1<<30))
	case bytes >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(bytes)/(1<<20))
	case bytes >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(bytes)/(1<<10))
	default:
		return fmt.Sprintf("%d B", bytes)
	}
}

func recordingTime(id string) string {
	if len(id) >= 24 {
		if stamp, err := time.Parse("2006-01-02T15-04-05.000Z", id[:19]+"."+id[20:24]); err == nil {
			return stamp.Format("2006-01-02 15:04:05 UTC")
		}
	}
	return id
}

var ui = template.Must(template.New("page").Funcs(template.FuncMap{
	"recordingTime":   recordingTime,
	"restoreMessage":  func(status *restoreStatus) string { return status.message() },
	"upgradeMessage":  func(status *upgradeStatus) string { return status.message() },
	"upgradeProgress": func(status *upgradeStatus) int { return status.progress() },
	"stamp":           func(seconds int64) string { return time.Unix(seconds, 0).UTC().Format(displayTime) },
	"isoTime":         func(seconds int64) string { return time.Unix(seconds, 0).UTC().Format(time.RFC3339) },
	"fileSize":        fileSize,
	"componentLabel":  func(key string) string { return displayLabel(componentLabels, key) },
	"auditLabel":      func(key string) string { return displayLabel(auditLabels, key) },
	"archiveTime": func(raw string) string {
		if stamp, err := time.Parse(time.RFC3339, raw); err == nil {
			return stamp.UTC().Format(displayTime)
		}
		return raw
	},
}).Parse(pages))

func csrfValue(w http.ResponseWriter, r *http.Request) string {
	token := cookie(r, csrfCookie)
	if len(token) != 43 {
		token = randomText(random(32))
		setCookie(w, csrfCookie, token, 0)
	}
	return token
}

func (g *gateway) render(w http.ResponseWriter, r *http.Request, p page) {
	g.renderTemplate(w, r, "page", p)
}

func (g *gateway) renderTemplate(w http.ResponseWriter, r *http.Request, name string, p page) {
	p.BrowserEnabled = g.browserEnabled
	p.CSRF = csrfValue(w, r)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// Pages are rendered per request from live state; a cached copy would show a
	// version or backup list that has since changed.
	w.Header().Set("Cache-Control", "no-store")
	var body bytes.Buffer
	if err := ui.ExecuteTemplate(&body, name, p); err != nil {
		slog.Error("template render failed", "view", p.View, "reason", err.Error())
		unavailable(w)
		return
	}
	if p.Status != 0 {
		w.WriteHeader(p.Status)
	}
	_, _ = body.WriteTo(w)
}
func (g *gateway) accountPage(w http.ResponseWriter, r *http.Request, s session) {
	p := page{View: "account", Title: "账户", Recent: stepped(s)}
	ctx := r.Context()
	// Each query closes before the next; SQLite uses a single writer connection.
	load := func(query string, receive func(func(...any) error) error, args ...any) error {
		rows, err := g.db.QueryContext(ctx, query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if err := receive(rows.Scan); err != nil {
				return err
			}
		}
		return rows.Err()
	}
	err := load("SELECT id,label FROM passkeys ORDER BY label", func(scan func(...any) error) error {
		var id []byte
		var label string
		if err := scan(&id, &label); err != nil {
			return err
		}
		p.Keys = append(p.Keys, namedKey{randomText(id), label})
		return nil
	})
	if err != nil {
		unavailable(w)
		return
	}
	now := time.Now().Unix()
	err = load("SELECT id,created,seen FROM sessions WHERE seen>? AND created>? ORDER BY seen DESC", func(scan func(...any) error) error {
		var other session
		if err := scan(&other.ID, &other.Created, &other.Seen); err != nil {
			return err
		}
		other.Current = other.ID == s.ID
		p.Sessions = append(p.Sessions, other)
		return nil
	}, now-g.idle, now-g.absolute)
	if err != nil {
		unavailable(w)
		return
	}
	err = load("SELECT at,event FROM audit ORDER BY id DESC LIMIT 40", func(scan func(...any) error) error {
		var e auditEvent
		if err := scan(&e.At, &e.Event); err != nil {
			return err
		}
		p.Events = append(p.Events, e)
		return nil
	})
	if err != nil {
		unavailable(w)
		return
	}
	g.render(w, r, p)
}
