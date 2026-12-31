package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"time"

	"etone/server/internal/api"
	"etone/server/internal/bootstrap"
	"etone/server/internal/config"
	"etone/server/internal/db"
	"etone/server/internal/realtime"
	"etone/server/internal/storage"
)

func main() {
	cfg := config.Load()
	ctx := context.Background()

	pool, err := db.Connect(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("connect database: %v", err)
	}
	defer pool.Close()
	if err := db.Migrate(ctx, pool); err != nil {
		log.Fatalf("migrate database: %v", err)
	}
	for _, username := range cfg.PlatformAdmins {
		if _, err := pool.Exec(ctx, `UPDATE users SET is_platform_admin = TRUE WHERE username = $1`, username); err != nil {
			log.Printf("promote platform admin %q: %v", username, err)
		}
	}
	if err := bootstrap.EnsureSuperAdmin(ctx, pool, cfg.SuperAdminPassword); err != nil {
		log.Fatalf("ensure super admin: %v", err)
	}
	store, err := storage.New(cfg.DataDir)
	if err != nil {
		log.Fatalf("init storage: %v", err)
	}
	hub := realtime.NewHub()
	srv := api.NewServer(pool, hub, store, cfg.JWTSecret, cfg.MaxUploadMB<<20, cfg.WebDir, cfg.DataDir)
	hub.SetOnMessage(srv.HandleWSMessage)

	httpSrv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Router(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("etone server listening on %s", cfg.Addr)
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Printf("server error: %v", err)
		os.Exit(1)
	}
}
