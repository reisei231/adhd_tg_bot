package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// Минимальный клиент Telegram Bot API: только то, что нужно боту.

type Update struct {
	UpdateID      int64          `json:"update_id"`
	Message       *Message       `json:"message,omitempty"`
	CallbackQuery *CallbackQuery `json:"callback_query,omitempty"`
}

type Message struct {
	MessageID int64  `json:"message_id"`
	Chat      Chat   `json:"chat"`
	From      *User  `json:"from,omitempty"`
	Text      string `json:"text,omitempty"`
	Voice     *Voice `json:"voice,omitempty"`
	Audio     *Voice `json:"audio,omitempty"`
}

type Chat struct {
	ID   int64  `json:"id"`
	Type string `json:"type"`
}

type User struct {
	ID        int64  `json:"id"`
	FirstName string `json:"first_name"`
}

type Voice struct {
	FileID   string `json:"file_id"`
	Duration int    `json:"duration"`
	FileSize int    `json:"file_size"`
	MimeType string `json:"mime_type"`
}

type CallbackQuery struct {
	ID      string   `json:"id"`
	From    User     `json:"from"`
	Message *Message `json:"message,omitempty"`
	Data    string   `json:"data"`
}

type Button struct {
	Text         string `json:"text"`
	CallbackData string `json:"callback_data"`
}

type Keyboard struct {
	InlineKeyboard [][]Button `json:"inline_keyboard"`
}

type TG struct {
	Base  string // https://api.telegram.org
	Token string
	HC    *http.Client
}

type tgResponse struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	Description string          `json:"description"`
}

func (t *TG) call(ctx context.Context, method string, payload any, out any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.Base+"/bot"+t.Token+"/"+method, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.HC.Do(req)
	if err != nil {
		return fmt.Errorf("telegram %s: %w", method, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	var r tgResponse
	if err := json.Unmarshal(raw, &r); err != nil {
		return fmt.Errorf("telegram %s: bad response (%d)", method, resp.StatusCode)
	}
	if !r.OK {
		return fmt.Errorf("telegram %s: %s", method, r.Description)
	}
	if out != nil {
		return json.Unmarshal(r.Result, out)
	}
	return nil
}

type sendMessageReq struct {
	ChatID      int64     `json:"chat_id"`
	MessageID   int64     `json:"message_id,omitempty"`
	Text        string    `json:"text"`
	ParseMode   string    `json:"parse_mode"`
	ReplyMarkup *Keyboard `json:"reply_markup,omitempty"`
}

// Send отправляет сообщение (HTML-разметка) и возвращает его id.
func (t *TG) Send(ctx context.Context, chatID int64, text string, kb *Keyboard) (int64, error) {
	var m Message
	err := t.call(ctx, "sendMessage", sendMessageReq{ChatID: chatID, Text: text, ParseMode: "HTML", ReplyMarkup: kb}, &m)
	return m.MessageID, err
}

// Edit заменяет текст и кнопки уже отправленного сообщения. kb == nil убирает кнопки.
func (t *TG) Edit(ctx context.Context, chatID, msgID int64, text string, kb *Keyboard) error {
	if kb == nil {
		kb = &Keyboard{InlineKeyboard: [][]Button{}}
	}
	err := t.call(ctx, "editMessageText", sendMessageReq{ChatID: chatID, MessageID: msgID, Text: text, ParseMode: "HTML", ReplyMarkup: kb}, nil)
	if err != nil && strings.Contains(err.Error(), "message is not modified") {
		return nil
	}
	return err
}

func (t *TG) AnswerCallback(ctx context.Context, id, text string) error {
	return t.call(ctx, "answerCallbackQuery", map[string]any{"callback_query_id": id, "text": text}, nil)
}

func (t *TG) Typing(ctx context.Context, chatID int64) {
	_ = t.call(ctx, "sendChatAction", map[string]any{"chat_id": chatID, "action": "typing"}, nil)
}

// Download скачивает файл (голосовое) по file_id.
func (t *TG) Download(ctx context.Context, fileID string) ([]byte, error) {
	var f struct {
		FilePath string `json:"file_path"`
	}
	if err := t.call(ctx, "getFile", map[string]any{"file_id": fileID}, &f); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.Base+"/file/bot"+t.Token+"/"+f.FilePath, nil)
	if err != nil {
		return nil, err
	}
	resp, err := t.HC.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("telegram file download: HTTP %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 2<<20))
}

func (t *TG) SetWebhook(ctx context.Context, url, secret string) error {
	return t.call(ctx, "setWebhook", map[string]any{
		"url":             url,
		"secret_token":    secret,
		"allowed_updates": []string{"message", "callback_query"},
		"max_connections": 5,
	}, nil)
}

func (t *TG) SetCommands(ctx context.Context) error {
	type cmd struct {
		Command     string `json:"command"`
		Description string `json:"description"`
	}
	return t.call(ctx, "setMyCommands", map[string]any{"commands": []cmd{
		{"today", "Что у меня сегодня"},
		{"tomorrow", "Что у меня завтра"},
		{"week", "Неделя вперёд"},
		{"inbox", "Дела без даты"},
		{"ideas", "Идеи"},
		{"shop", "Список покупок"},
		{"tz", "Часовой пояс, например /tz +3"},
		{"help", "Как пользоваться"},
	}}, nil)
}
