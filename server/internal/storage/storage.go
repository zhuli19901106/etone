package storage

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Store keeps uploaded blobs on local disk under <root>/<orgID>/<fileID>.
// It is intentionally small so it can later be swapped for S3/MinIO.
type Store struct {
	root string
}

func New(root string) (*Store, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(abs, "uploads"), 0o755); err != nil {
		return nil, err
	}
	return &Store{root: filepath.Join(abs, "uploads")}, nil
}

func (s *Store) keyPath(key string) (string, error) {
	clean := filepath.Clean(key)
	if clean == "." || strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
		return "", fmt.Errorf("invalid storage key")
	}
	return filepath.Join(s.root, clean), nil
}

func (s *Store) Save(key string, r io.Reader) (int64, error) {
	p, err := s.keyPath(key)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return 0, err
	}
	tmp := p + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return 0, err
	}
	n, copyErr := io.Copy(f, r)
	closeErr := f.Close()
	if copyErr != nil {
		os.Remove(tmp)
		return 0, copyErr
	}
	if closeErr != nil {
		os.Remove(tmp)
		return 0, closeErr
	}
	if err := os.Rename(tmp, p); err != nil {
		os.Remove(tmp)
		return 0, err
	}
	return n, nil
}

func (s *Store) Open(key string) (*os.File, error) {
	p, err := s.keyPath(key)
	if err != nil {
		return nil, err
	}
	return os.Open(p)
}
