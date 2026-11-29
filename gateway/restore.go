package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const restorePath = "/mgmt/backup/restore"

var backupID = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}Z\.[0-9a-f]{12}$`)

type restoreStatus struct {
	ID     string `json:"id"`
	From   string `json:"from"`
	To     string `json:"to"`
	Safety string `json:"safety"`
	Phase  string `json:"phase"`
	Result string `json:"result"`
	Error  string `json:"error"`
}

var restorePhases = map[string]string{
	"validate": "校验归档与 DSH 版本", "backup": "备份当前 DSH_HOME", "restore": "恢复 DSH_HOME",
	"restart": "验证恢复后的 DSH Web", "recover": "恢复操作前的状态",
}
var restoreResults = map[string]string{
	"running": "进行中", "failed": "恢复失败", "restored": "已恢复并通过启动检查",
	"rolled-back": "恢复失败，已还原操作前的状态", "recovery-failed": "恢复未完成，请检查安全备份", "interrupted": "恢复已中断",
}
var restoreFailures = map[string]string{
	"MISSING": "备份归档已不存在。", "MANIFEST": "备份清单缺失或无效。", "CHECKSUM": "归档校验失败。",
	"OWNER": "备份的文件所有者与当前 Runtime 不匹配。", "VERSION": "备份对应的 DSH 版本尚未安装。",
	"CHECK": "无法校验所选归档。", "BACKUP": "未能创建操作前的备份。", "BOOT": "DSH Web 启动检查失败。", "WRITE": "写入 DSH_HOME 失败。",
}

func (s restoreStatus) message() string {
	if s.Result == "running" || s.Result == "interrupted" {
		return restoreResults[s.Result] + " · " + restorePhases[s.Phase]
	}
	if failure := restoreFailures[s.Error]; failure != "" {
		return restoreResults[s.Result] + " · " + failure
	}
	return restoreResults[s.Result]
}

func readRestoreStatus() *restoreStatus {
	dir := filepath.Join(runtimeHome(os.Getenv("WORKSTATION_DSH_HOME")), "runtime")
	file, err := os.OpenFile(filepath.Join(dir, "restore-status.json"), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	var s restoreStatus
	if json.NewDecoder(io.LimitReader(file, 8<<10)).Decode(&s) != nil || !backupID.MatchString(s.ID) ||
		restorePhases[s.Phase] == "" || restoreResults[s.Result] == "" {
		return nil
	}
	if s.Result == "running" {
		guard, err := os.OpenFile(filepath.Join(dir, ".serve.lock"), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err == nil {
			if syscall.Flock(int(guard.Fd()), syscall.LOCK_SH|syscall.LOCK_NB) == nil {
				s.Result = "interrupted"
			}
			guard.Close()
		}
	}
	return &s
}

func (g *gateway) restoreStatus(w http.ResponseWriter, r *http.Request) {
	status := readRestoreStatus()
	if status == nil {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, map[string]any{"status": status, "message": status.message()})
}

func (g *gateway) restoreBackup(w http.ResponseWriter, r *http.Request, s session) {
	id := r.URL.Query().Get("id")
	if r.Method == http.MethodPost {
		id = r.PostForm.Get("id")
	}
	if !backupID.MatchString(id) {
		http.Error(w, "Invalid backup ID", http.StatusBadRequest)
		return
	}
	if !stepped(s) {
		http.Redirect(w, r, nextURL("/_auth/stepup", restorePath+"?id="+id), http.StatusSeeOther)
		return
	}
	p := page{View: "restore", Title: "恢复 DSH 配置", BackupID: id}
	for _, backup := range readBackups(os.Getenv("WORKSTATION_BACKUP_DIR")) {
		if backup.ID == id && backup.HasManifest {
			p.TargetVersion = backup.Version
			p.Backups = []backupEntry{backup}
			break
		}
	}
	if len(p.Backups) == 0 {
		p.Status = http.StatusNotFound
		p.Error = "所选备份归档或清单不可用。"
		g.render(w, r, p)
		return
	}
	if r.Method == http.MethodPost {
		if strings.TrimSpace(r.PostForm.Get("confirm")) != id {
			p.Status = http.StatusBadRequest
			p.Error = "输入的备份 ID 与所选归档不一致。"
		} else {
			ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
			reply, err := g.runtimeAction(r.WithContext(ctx), "restore", map[string]any{"id": id})
			cancel()
			if ok, _ := reply["ok"].(bool); err == nil && ok {
				g.failure(r, "runtime_restore")
				http.Redirect(w, r, "/mgmt/backup", http.StatusSeeOther)
				return
			}
			g.failure(r, "runtime_restore_denied")
			p.Status = http.StatusServiceUnavailable
			p.Error = "Runtime 暂时无法受理恢复。"
			if err != nil && err.Error() == "UPGRADE_BUSY" {
				p.Status = http.StatusConflict
				p.Error = "Runtime 正在维护，请等待当前操作结束。"
			}
		}
	}
	g.render(w, r, p)
}
