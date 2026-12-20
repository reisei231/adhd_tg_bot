//go:build js && wasm

package main

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"strconv"
	"strings"

	"github.com/syumai/workers-go"
	"github.com/syumai/workers-go/cloudflare"
	"github.com/syumai/workers-go/cloudflare/cron"
	_ "github.com/syumai/workers-go/cloudflare/d1"
	"github.com/syumai/workers-go/cloudflare/fetch"

	"adhdbot/app"
)

// Каждый вызов воркера (вебхук или cron) запускает main() заново в новом экземпляре WASM,
// поэтому бота собираем прямо в обработчике: переменные окружения и D1 доступны только там.
func newBot() (*app.Bot, error) {
	db, err := sql.Open("d1", "DB")
	if err != nil {
		return nil, err
	}
	cfg := app.Config{
		TGToken:  cloudflare.Getenv("TG_TOKEN"),
		TGSecret: cloudflare.Getenv("TG_SECRET"),
		TGBase:   envOr("TG_API_BASE", "https://api.telegram.org"),
		YCKey:    cloudflare.Getenv("YC_API_KEY"),
		YCFolder: cloudflare.Getenv("YC_FOLDER"),
		LLMBase:  envOr("LLM_BASE", "https://llm.api.cloud.yandex.net/v1"),
		STTBase:  envOr("STT_BASE", "https://stt.api.cloud.yandex.net"),
		Models:   splitList(envOr("LLM_MODELS", "qwen4-35b-a3b,deepseek-v4.1-flash")),
		Allowed:  map[int64]bool{},
	}
	for _, s := range splitList(cloudflare.Getenv("ALLOWED_CHATS")) {
		if id, err := strconv.ParseInt(s, 10, 64); err == nil {
			cfg.Allowed[id] = true
		}
	}
	hc := fetch.NewClient().HTTPClient(fetch.RedirectModeFollow)
	return app.New(cfg, db, hc), nil
}

func envOr(name, def string) string {
	if v := cloudflare.Getenv(name); v != "" {
		return v
	}
	return def
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		b, err := newBot()
		if err != nil {
			log.Printf("init: %v", err)
			http.Error(w, "init error", http.StatusInternalServerError)
			return
		}
		b.ServeHTTP(w, r)
	})
	cron.ScheduleTaskNonBlock(func(ctx context.Context) error {
		b, err := newBot()
		if err != nil {
			return err
		}
		if err := b.RunCron(ctx); err != nil {
			log.Printf("cron: %v", err)
		}
		return nil
	})
	workers.Serve(nil)
}
