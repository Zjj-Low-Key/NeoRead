package neoread

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspacePreferencesTakeover(t *testing.T) {
	store := testServer(t).Store
	profile := t.TempDir()
	root, err := filepath.EvalSymlinks(store.Root)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(profile, fmt.Sprintf("workspace-%x.json", sha256.Sum256([]byte(root))))
	if err := store.AdoptWorkspacePreferences(profile); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`INSERT OR REPLACE INTO settings VALUES('neoread','{"appearance":"light","futureSetting":{"keep":42}}')`); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(`{"reader":{"appearance":"sage","documentTabs":true,"readingSession":{"active":"a"}},"guide":{"onboarded":true},"tags":{"bad":"  "}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.AdoptWorkspacePreferences(profile); err == nil {
		t.Fatal("invalid tag committed a partial takeover")
	}
	var appearance string
	if err := store.DB.QueryRow(`SELECT json_extract(value,'$.appearance') FROM settings WHERE key='neoread'`).Scan(&appearance); err != nil || appearance != "light" {
		t.Fatalf("previous preference lost: %s, %v", appearance, err)
	}
	if err := os.WriteFile(file, []byte(`{"reader":{"appearance":"sage","documentTabs":true,"readingSession":{"active":"a"}},"guide":{"onboarded":true},"tags":{"unassigned":"Unassigned"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.AdoptWorkspacePreferences(profile); err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err := store.DB.QueryRow(`SELECT json_extract(value,'$.futureSetting.keep')=42 AND json_extract(value,'$.appearance')='sage' AND json_extract(value,'$.readingSession.active')='a' AND EXISTS(SELECT 1 FROM paper_tag_names WHERE name='Unassigned') FROM settings WHERE key='neoread'`).Scan(&ok); err != nil || !ok {
		t.Fatalf("session, existing settings or unused tag lost: %v", err)
	}
	if _, err := store.DB.Exec(`UPDATE settings SET value=json_set(value,'$.appearance','sepia') WHERE key='neoread'`); err != nil {
		t.Fatal(err)
	}
	if err := store.AdoptWorkspacePreferences(profile); err != nil {
		t.Fatal(err)
	}
	if err := store.DB.QueryRow(`SELECT json_extract(value,'$.appearance') FROM settings WHERE key='neoread'`).Scan(&appearance); err != nil || appearance != "sepia" {
		t.Fatalf("restart overwrote the new preference: %s, %v", appearance, err)
	}
}
