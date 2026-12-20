package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// LLM — OpenAI-совместимый API Yandex AI Studio. Модели перебираются по порядку:
// если основная не ответила или ответила мусором, пробуем запасную.
type LLM struct {
	Base   string // https://llm.api.cloud.yandex.net/v1
	APIKey string
	Folder string
	Models []string // например: qwen4-35b-a3b, deepseek-v4.1-flash
	HC     *http.Client
}

type chatMsg struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatReq struct {
	Model           string            `json:"model"`
	Messages        []chatMsg         `json:"messages"`
	Temperature     float64           `json:"temperature"`
	MaxTokens       int               `json:"max_tokens"`
	ReasoningEffort string            `json:"reasoning_effort,omitempty"`
	ResponseFormat  map[string]string `json:"response_format,omitempty"`
}

type chatResp struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// Chat возвращает текст ответа. validate (может быть nil) проверяет ответ;
// если проверка не прошла, пробуем следующую модель.
func (l *LLM) Chat(ctx context.Context, system, user string, jsonMode bool, validate func(string) error) (string, error) {
	var errs []string
	for _, m := range l.Models {
		out, err := l.chatOnce(ctx, m, system, user, jsonMode)
		if err == nil && validate != nil {
			err = validate(out)
		}
		if err == nil {
			return out, nil
		}
		errs = append(errs, m+": "+err.Error())
	}
	return "", errors.New(strings.Join(errs, "; "))
}

func (l *LLM) chatOnce(ctx context.Context, model, system, user string, jsonMode bool) (string, error) {
	r := chatReq{
		Model:           "gpt://" + l.Folder + "/" + model + "/latest",
		Messages:        []chatMsg{{"system", system}, {"user", user}},
		Temperature:     0,
		MaxTokens:       2000,
		ReasoningEffort: "low",
	}
	if jsonMode {
		r.ResponseFormat = map[string]string{"type": "json_object"}
	}
	body, _ := json.Marshal(r)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, l.Base+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Api-Key "+l.APIKey)
	resp, err := l.HC.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	var cr chatResp
	if err := json.Unmarshal(raw, &cr); err != nil {
		return "", fmt.Errorf("HTTP %d: bad JSON", resp.StatusCode)
	}
	if cr.Error != nil {
		return "", fmt.Errorf("HTTP %d: %s", resp.StatusCode, cr.Error.Message)
	}
	if len(cr.Choices) == 0 {
		return "", fmt.Errorf("HTTP %d: no choices", resp.StatusCode)
	}
	return strings.TrimSpace(cr.Choices[0].Message.Content), nil
}

// STT — синхронное распознавание Yandex SpeechKit (до 30 секунд, до 1 МБ, OGG/Opus как у Telegram).
type STT struct {
	Base   string // https://stt.api.cloud.yandex.net
	APIKey string
	Folder string
	HC     *http.Client
}

func (s *STT) Recognize(ctx context.Context, ogg []byte) (string, error) {
	q := url.Values{"lang": {"ru-RU"}, "format": {"oggopus"}}
	if s.Folder != "" {
		q.Set("folderId", s.Folder)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Base+"/speech/v1/stt:recognize?"+q.Encode(), bytes.NewReader(ogg))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Api-Key "+s.APIKey)
	resp, err := s.HC.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	var r struct {
		Result       string `json:"result"`
		ErrorMessage string `json:"error_message"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return "", fmt.Errorf("speechkit HTTP %d: bad JSON", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("speechkit HTTP %d: %s", resp.StatusCode, r.ErrorMessage)
	}
	return strings.TrimSpace(r.Result), nil
}
