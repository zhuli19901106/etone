package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Server) nodeIsDescendantOf(ctx context.Context, candidateID, ancestorID string) bool {
	cur := candidateID
	for i := 0; i < 200 && cur != ""; i++ {
		var parentID *string
		if err := s.DB.QueryRow(ctx, `SELECT parent_id FROM doc_nodes WHERE id = $1`, cur).Scan(&parentID); err != nil {
			return false
		}
		if cur == ancestorID {
			return true
		}
		if parentID == nil || *parentID == "" {
			return false
		}
		cur = *parentID
	}
	return false
}

func (s *Server) handleMoveDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "editor") {
		writeErr(w, http.StatusForbidden, "你无权移动该内容")
		return
	}
	var req struct {
		ParentID *string `json:"parent_id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	var targetParent *string
	if req.ParentID != nil && strings.TrimSpace(*req.ParentID) != "" {
		pid := strings.TrimSpace(*req.ParentID)
		if !validUUID(pid) || pid == id {
			writeErr(w, http.StatusBadRequest, "目标目录不合法")
			return
		}
		parent, _, _, err := s.loadDocNode(ctx, pid, o.ID)
		if err != nil || parent.Type != "folder" || parent.SpaceID != n.SpaceID {
			writeErr(w, http.StatusBadRequest, "只能移动到同一空间内的文件夹")
			return
		}
		if s.nodeIsDescendantOf(ctx, parent.ID, id) {
			writeErr(w, http.StatusBadRequest, "不能将文件夹移动到自身或其子目录")
			return
		}
		pRole, err := s.effectiveDocRole(ctx, parent.ID, u.ID)
		if err != nil || !docRoleAtLeast(pRole, "editor") {
			writeErr(w, http.StatusForbidden, "你没有权限移动到该目录")
			return
		}
		targetParent = &parent.ID
	} else {
		spaceRole, _ := s.effectiveSpaceRole(ctx, n.SpaceID, u.ID)
		if !docRoleAtLeast(spaceRoleToNodeRole(spaceRole), "editor") {
			writeErr(w, http.StatusForbidden, "你没有权限移动到空间根目录")
			return
		}
	}
	if _, err := s.DB.Exec(ctx, `UPDATE doc_nodes SET parent_id = $3, updated_by = $4, updated_at = now() WHERE id = $1 AND org_id = $2`,
		id, o.ID, targetParent, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "移动失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "node_moved"})
	updated, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	updated.Role = role
	writeJSON(w, http.StatusOK, updated)
}

func copyNodeTitle(title string) string {
	suffix := " 副本"
	r := []rune(title)
	if len(r) > 120-len([]rune(suffix)) {
		r = r[:120-len([]rune(suffix))]
	}
	return string(r) + suffix
}

func (s *Server) copyDocSubtree(ctx context.Context, tx pgx.Tx, orgID, srcID string, parentID *string, userID string, isRoot bool, sourceTitle string) (string, error) {
	var src DocNode
	err := tx.QueryRow(ctx, `
		SELECT id, org_id, space_id, parent_id, type, title, content, created_by
		FROM doc_nodes WHERE id = $1 AND org_id = $2`, srcID, orgID).
		Scan(&src.ID, &src.OrgID, &src.SpaceID, &src.ParentID, &src.Type, &src.Title, &src.Content, &src.CreatedBy)
	if err != nil {
		return "", err
	}
	title := sourceTitle
	if title == "" {
		if isRoot {
			title = copyNodeTitle(src.Title)
		} else {
			title = src.Title
		}
	}
	newID := uuidString()
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_nodes(id, org_id, space_id, parent_id, type, title, content, created_by, updated_by)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
		newID, orgID, src.SpaceID, parentID, src.Type, title, src.Content, userID); err != nil {
		return "", err
	}
	// Copy explicit permissions, ensuring the copying user is an owner on the copy.
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_node_permissions(node_id, user_id, role, granted_by)
		SELECT $1, p.user_id, p.role, $2 FROM doc_node_permissions p WHERE p.node_id = $3
		ON CONFLICT (node_id, user_id) DO NOTHING`, newID, userID, srcID); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_node_org_permissions(node_id, department_id, role, granted_by)
		SELECT $1, p.department_id, p.role, $2 FROM doc_node_org_permissions p WHERE p.node_id = $3
		ON CONFLICT (node_id, department_id) DO NOTHING`, newID, userID, srcID); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_node_permissions(node_id, user_id, role, granted_by) VALUES($1,$2,'owner',$2)
		ON CONFLICT (node_id, user_id) DO UPDATE SET role = 'owner'`, newID, userID); err != nil {
		return "", err
	}
	if src.Type == "folder" {
		rows, err := tx.Query(ctx, `SELECT id FROM doc_nodes WHERE parent_id = $1 AND org_id = $2 ORDER BY created_at`, srcID, orgID)
		if err != nil {
			return "", err
		}
		childIDs := []string{}
		for rows.Next() {
			var cid string
			if rows.Scan(&cid) == nil {
				childIDs = append(childIDs, cid)
			}
		}
		rows.Close()
		for _, cid := range childIDs {
			if _, err := s.copyDocSubtree(ctx, tx, orgID, cid, &newID, userID, false, ""); err != nil {
				return "", err
			}
		}
	}
	return newID, nil
}

func uuidString() string {
	return uuid.NewString()
}

func (s *Server) handleCopyDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, _ := s.effectiveDocRole(ctx, id, u.ID)
	if !docRoleAtLeast(role, "editor") {
		writeErr(w, http.StatusForbidden, "你无权复制该内容")
		return
	}
	var req struct {
		ParentID *string `json:"parent_id"`
	}
	_ = decodeJSON(r, &req)
	var parentID *string
	if req.ParentID != nil && strings.TrimSpace(*req.ParentID) != "" {
		pid := strings.TrimSpace(*req.ParentID)
		if !validUUID(pid) {
			writeErr(w, http.StatusBadRequest, "目标目录不合法")
			return
		}
		parent, _, _, err := s.loadDocNode(ctx, pid, o.ID)
		if err != nil || parent.Type != "folder" || parent.SpaceID != n.SpaceID {
			writeErr(w, http.StatusBadRequest, "只能复制到同一空间内的文件夹")
			return
		}
		pRole, _ := s.effectiveDocRole(ctx, parent.ID, u.ID)
		if !docRoleAtLeast(pRole, "editor") {
			writeErr(w, http.StatusForbidden, "你没有权限复制到该目录")
			return
		}
		parentID = &parent.ID
	} else if n.ParentID != nil && *n.ParentID != "" {
		pRole, _ := s.effectiveDocRole(ctx, *n.ParentID, u.ID)
		if !docRoleAtLeast(pRole, "editor") {
			writeErr(w, http.StatusForbidden, "你没有权限复制到该目录")
			return
		}
		pid := *n.ParentID
		parentID = &pid
	} else {
		spRole, _ := s.effectiveSpaceRole(ctx, n.SpaceID, u.ID)
		if !docRoleAtLeast(spaceRoleToNodeRole(spRole), "editor") {
			writeErr(w, http.StatusForbidden, "你没有权限在该空间创建副本")
			return
		}
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "复制失败")
		return
	}
	defer tx.Rollback(ctx)
	newID, err := s.copyDocSubtree(ctx, tx, o.ID, id, parentID, u.ID, true, "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "复制失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "复制失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": newID, "action": "node_created"})
	created, _, _, err := s.loadDocNode(ctx, newID, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询副本失败")
		return
	}
	created.Role, _ = s.effectiveDocRole(ctx, newID, u.ID)
	writeJSON(w, http.StatusCreated, created)
}

func sheetToCSV(content string) ([]byte, error) {
	var data struct {
		Rows  int `json:"rows"`
		Cols  int `json:"cols"`
		Cells map[string]struct {
			V string `json:"v"`
		} `json:"cells"`
	}
	if strings.TrimSpace(content) != "" {
		if err := json.Unmarshal([]byte(content), &data); err != nil {
			return nil, err
		}
	}
	maxR, maxC := 0, 0
	type pos struct{ r, c int }
	values := map[pos]string{}
	for ref, cell := range data.Cells {
		m := regexpCellRef.FindStringSubmatch(strings.ToUpper(ref))
		if m == nil {
			continue
		}
		c := 0
		for _, ch := range m[1] {
			c = c*26 + int(ch-'A'+1)
		}
		c--
		r, _ := strconv.Atoi(m[2])
		r--
		if r < 0 || c < 0 {
			continue
		}
		values[pos{r, c}] = cell.V
		if r+1 > maxR {
			maxR = r + 1
		}
		if c+1 > maxC {
			maxC = c + 1
		}
	}
	if maxR == 0 || maxC == 0 {
		return []byte{}, nil
	}
	var buf bytes.Buffer
	buf.WriteString("\ufeff")
	w := csv.NewWriter(&buf)
	for r := 0; r < maxR; r++ {
		row := make([]string, maxC)
		for c := 0; c < maxC; c++ {
			row[c] = values[pos{r, c}]
		}
		_ = w.Write(row)
	}
	w.Flush()
	return buf.Bytes(), w.Error()
}

var regexpCellRef = regexp.MustCompile(`^([A-Z]+)(\d+)$`)

func safeFilename(name, ext string) string {
	name = strings.TrimSpace(name)
	name = strings.NewReplacer("/", "_", "\\", "_", ":", "_", "*", "_", "?", "_", "\"", "_", "<", "_", ">", "_", "|", "_").Replace(name)
	if name == "" {
		name = "文档"
	}
	return name + ext
}

func docDownloadPayload(n *DocNode) ([]byte, string, string, error) {
	if n.Type == "sheet" {
		data, err := sheetToCSV(n.Content)
		if err != nil {
			return nil, "", "", err
		}
		return data, safeFilename(n.Title, ".csv"), "text/csv; charset=utf-8", nil
	}
	return []byte(n.Content), safeFilename(n.Title, ".md"), "text/markdown; charset=utf-8", nil
}

func (s *Server) writeFolderZip(ctx context.Context, w http.ResponseWriter, root *DocNode) error {
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": safeFilename(root.Title, ".zip")}))
	zw := zip.NewWriter(w)
	defer zw.Close()
	var walk func(node *DocNode, prefix string) error
	walk = func(node *DocNode, prefix string) error {
		if node.Type == "folder" {
			rows, err := s.DB.Query(ctx, `SELECT id FROM doc_nodes WHERE parent_id = $1 ORDER BY created_at`, node.ID)
			if err != nil {
				return err
			}
			ids := []string{}
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					ids = append(ids, id)
				}
			}
			rows.Close()
			nextPrefix := prefix
			if node.ID != root.ID {
				nextPrefix = prefix + safeFilename(node.Title, "") + "/"
			}
			for _, id := range ids {
				child, err := s.loadNodeByID(ctx, id)
				if err != nil {
					continue
				}
				if err := walk(child, nextPrefix); err != nil {
					return err
				}
			}
			return nil
		}
		data, filename, _, err := docDownloadPayload(node)
		if err != nil {
			return err
		}
		f, err := zw.Create(prefix + filename)
		if err != nil {
			return err
		}
		_, err = f.Write(data)
		return err
	}
	return walk(root, "")
}

func (s *Server) loadNodeByID(ctx context.Context, id string) (*DocNode, error) {
	var n DocNode
	err := s.DB.QueryRow(ctx, `
		SELECT id, org_id, space_id, parent_id, type, title, content, created_by, updated_by, meeting_id, created_at, updated_at
		FROM doc_nodes WHERE id = $1`, id).
		Scan(&n.ID, &n.OrgID, &n.SpaceID, &n.ParentID, &n.Type, &n.Title, &n.Content, &n.CreatedBy, &n.UpdatedBy, &n.MeetingID, &n.CreatedAt, &n.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func (s *Server) handleDownloadDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil || !docRoleAtLeast(role, "viewer") {
		writeErr(w, http.StatusForbidden, "你无权下载该内容")
		return
	}
	if n.Type == "folder" {
		if err := s.writeFolderZip(ctx, w, n); err != nil {
			// headers may already be written; nothing else we can do
			return
		}
		return
	}
	data, filename, contentType, err := docDownloadPayload(n)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "导出失败")
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	_, _ = io.Copy(w, bytes.NewReader(data))
}


