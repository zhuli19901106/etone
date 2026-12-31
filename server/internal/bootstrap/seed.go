package bootstrap

import (
	"context"
	"errors"
	"strings"

	"etone/server/internal/auth"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	SuperAdminUsername    = "superadmin"
	SuperAdminDisplayName = "super admin"
)

// EnsureSuperAdmin makes sure the built-in super admin account exists and has
// the platform-admin + super-admin flags and a personal organization. The
// password is only applied when the account is first created.
func EnsureSuperAdmin(ctx context.Context, pool *pgxpool.Pool, password string) error {
	if strings.TrimSpace(password) == "" {
		password = "superadmin123"
	}
	var userID string
	err := pool.QueryRow(ctx, `SELECT id FROM users WHERE username = $1`, SuperAdminUsername).Scan(&userID)
	if err == nil {
		if _, err := pool.Exec(ctx, `UPDATE users SET is_platform_admin = TRUE, is_super_admin = TRUE WHERE id = $1`, userID); err != nil {
			return err
		}
		return ensurePersonalOrg(ctx, pool, userID, SuperAdminDisplayName)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		return err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	userID = uuid.NewString()
	if _, err := tx.Exec(ctx, `
		INSERT INTO users(id, username, display_name, password_hash, avatar_color, is_platform_admin, is_super_admin)
		VALUES($1, $2, $3, $4, $5, TRUE, TRUE)`,
		userID, SuperAdminUsername, SuperAdminDisplayName, hash, auth.AvatarColor(SuperAdminUsername)); err != nil {
		return err
	}
	orgID := uuid.NewString()
	if _, err := tx.Exec(ctx, `INSERT INTO orgs(id, name, is_personal, created_by) VALUES($1, $2, TRUE, $3)`,
		orgID, SuperAdminDisplayName+"的组织", userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, 'owner')`, orgID, userID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func ensurePersonalOrg(ctx context.Context, pool *pgxpool.Pool, userID, displayName string) error {
	var orgID string
	err := pool.QueryRow(ctx, `
		SELECT o.id FROM orgs o JOIN org_members om ON om.org_id = o.id
		WHERE o.created_by = $1 AND o.is_personal = TRUE AND om.user_id = $1 LIMIT 1`, userID).Scan(&orgID)
	if err == nil {
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	err = tx.QueryRow(ctx, `SELECT id FROM orgs WHERE created_by = $1 AND is_personal = TRUE ORDER BY created_at ASC LIMIT 1`, userID).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		orgID = uuid.NewString()
		if _, err := tx.Exec(ctx, `INSERT INTO orgs(id, name, is_personal, created_by) VALUES($1, $2, TRUE, $3)`,
			orgID, displayName+"的组织", userID); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, 'owner') ON CONFLICT DO NOTHING`, orgID, userID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
