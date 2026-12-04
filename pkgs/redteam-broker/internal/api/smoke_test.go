package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// TestSmokeServerStartsAndServesHealthz boots the broker's HTTP handler behind a
// real listener, the way cmd/broker does, and checks that the health probe
// answers. `go test ./...` runs it; it needs no signed scope files because the
// fixture builds them in memory.
func TestSmokeServerStartsAndServesHealthz(t *testing.T) {
	f := newFixture(t, "127.0.0.1", nil)
	listener := httptest.NewServer(f.server.Handler())
	t.Cleanup(listener.Close)

	resp, err := http.Get(listener.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read /healthz body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz status = %d, want 200", resp.StatusCode)
	}
	if len(body) == 0 {
		t.Fatal("GET /healthz returned an empty body")
	}
}
