package api

import (
	"bytes"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type FileMeta struct {
	ID         string    `json:"id"`
	OrgID      string    `json:"org_id"`
	UploaderID string    `json:"uploader_id"`
	Name       string    `json:"name"`
	Mime       string    `json:"mime"`
	Size       int64     `json:"size"`
	CreatedAt  time.Time `json:"created_at"`
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	limit := s.MaxUpload + (1 << 20)
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, "上传失败：文件过大或格式错误")
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "请选择要上传的文件")
		return
	}
	defer file.Close()
	name := sanitizeFilename(header.Filename)
	if name == "" {
		name = "未命名文件"
	}
	head := make([]byte, 512)
	n, _ := io.ReadFull(file, head)
	head = head[:n]

	fileMime := header.Header.Get("Content-Type")
	extMime := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
	if extMime != "" && (fileMime == "" || fileMime == "application/octet-stream") {
		fileMime = extMime
	}
	if fileMime == "" || fileMime == "application/octet-stream" {
		fileMime = http.DetectContentType(head)
	}
	if fileMime == "" {
		fileMime = "application/octet-stream"
	}

	fileID := uuid.NewString()
	key := o.ID + "/" + fileID
	size, err := s.Store.Save(key, io.MultiReader(bytes.NewReader(head), file))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存文件失败")
		return
	}
	if size > s.MaxUpload {
		writeErr(w, http.StatusRequestEntityTooLarge, "文件超过大小限制")
		return
	}
	var createdAt time.Time
	err = s.DB.QueryRow(r.Context(), `
		INSERT INTO files(id, org_id, uploader_id, name, mime, size, storage_key)
		VALUES($1, $2, $3, $4, $5, $6, $7) RETURNING created_at`,
		fileID, o.ID, u.ID, name, fileMime, size, key).Scan(&createdAt)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存文件记录失败")
		return
	}
	writeJSON(w, http.StatusCreated, FileMeta{
		ID: fileID, OrgID: o.ID, UploaderID: u.ID, Name: name, Mime: fileMime, Size: size, CreatedAt: createdAt,
	})
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	ctx := r.Context()
	var fm FileMeta
	var storageKey string
	err := s.DB.QueryRow(ctx, `
		SELECT id, org_id, uploader_id, name, mime, size, storage_key, created_at FROM files WHERE id = $1`, id).
		Scan(&fm.ID, &fm.OrgID, &fm.UploaderID, &fm.Name, &fm.Mime, &fm.Size, &storageKey, &fm.CreatedAt)
	if err == pgx.ErrNoRows {
		writeErr(w, http.StatusNotFound, "文件不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文件失败")
		return
	}
	var isMember bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, fm.OrgID, u.ID).Scan(&isMember)
	if !isMember {
		writeErr(w, http.StatusForbidden, "无权访问该文件")
		return
	}
	fh, err := s.Store.Open(storageKey)
	if err != nil {
		writeErr(w, http.StatusNotFound, "文件已丢失")
		return
	}
	defer fh.Close()

	disposition := "attachment"
	if r.URL.Query().Get("download") != "1" {
		switch {
		case strings.HasPrefix(fm.Mime, "image/"), strings.HasPrefix(fm.Mime, "video/"),
			strings.HasPrefix(fm.Mime, "audio/"), fm.Mime == "application/pdf":
			disposition = "inline"
		}
	}
	if cd := mime.FormatMediaType(disposition, map[string]string{"filename": fm.Name}); cd != "" {
		w.Header().Set("Content-Disposition", cd)
	}
	w.Header().Set("Content-Type", fm.Mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, "", fm.CreatedAt, fh)
}

func sanitizeFilename(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.TrimSpace(strings.Trim(name, "."))
	if len([]rune(name)) > 200 {
		r := []rune(name)
		name = string(r[:200])
	}
	return name
}

var _ = multipart.ErrMessageTooLarge
