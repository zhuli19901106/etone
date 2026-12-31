package config

import (
	"os"
	"strconv"
	"strings"
)

type Config struct {
	Addr               string
	DatabaseURL        string
	DataDir            string
	WebDir             string
	JWTSecret          string
	MaxUploadMB        int64
	PlatformAdmins     []string
	SuperAdminPassword string
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func Load() Config {
	maxUpload := int64(500)
	if v := os.Getenv("ETONE_MAX_UPLOAD_MB"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			maxUpload = n
		}
	}
	platformAdmins := []string{}
	for _, name := range strings.Split(env("ETONE_PLATFORM_ADMINS", ""), ",") {
		if n := strings.TrimSpace(name); n != "" {
			platformAdmins = append(platformAdmins, n)
		}
	}
	return Config{
		Addr:               env("ETONE_ADDR", ":28080"),
		DatabaseURL:        env("ETONE_DATABASE_URL", "postgres://etone:etone@127.0.0.1:25432/etone?sslmode=disable"),
		DataDir:            env("ETONE_DATA_DIR", "./data"),
		WebDir:             os.Getenv("ETONE_WEB_DIR"),
		JWTSecret:          env("ETONE_JWT_SECRET", "etone-dev-secret-change-me"),
		MaxUploadMB:        maxUpload,
		PlatformAdmins:     platformAdmins,
		SuperAdminPassword: env("ETONE_SUPERADMIN_PASSWORD", "superadmin123"),
	}
}
