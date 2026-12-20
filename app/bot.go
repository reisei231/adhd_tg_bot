package app

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	TGToken  string
	TGSecret string // секрет вебхука (заголовок X-Telegram-Bot-Api-Secret-Token)
	TGBase   string
	YCKey    string
	YCFolder string
	LLMBase  string
	STTBase  string
	Models   []string
	Allowed  map[int64]bool // пусто — пускать всех
}

type Bot struct {
	Cfg Config
	TG  *TG
	LLM *LLM
	STT *STT
	S   *Store
	Now func() time.Time
}

func New(cfg Config, db *sql.DB, hc *http.Client) *Bot {
	return &Bot{
		Cfg: cfg,
		TG:  &TG{Base: cfg.TGBase, Token: cfg.TGToken, HC: hc},
		LLM: &LLM{Base: cfg.LLMBase, APIKey: cfg.YCKey, Folder: cfg.YCFolder, Models: cfg.Models, HC: hc},
		STT: &STT{Base: cfg.STTBase, APIKey: cfg.YCKey, Folder: cfg.YCFolder, HC: hc},
		S:   &Store{DB: db},
		Now: time.Now,
	}
}

// ---------- HTTP ----------

func (b *Bot) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/tg":
		b.serveWebhook(w, r)
	case "/setup":
		b.serveSetup(w, r)
	default:
		io.WriteString(w, "ok")
	}
}

func secretOK(got, want string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func (b *Bot) serveWebhook(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || !secretOK(r.Header.Get("X-Telegram-Bot-Api-Secret-Token"), b.Cfg.TGSecret) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	var u Update
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&u); err != nil {
		http.Error(w, "bad update", http.StatusBadRequest)
		return
	}
	if err := b.HandleUpdate(r.Context(), u); err != nil {
		log.Printf("update %d: %v", u.UpdateID, err)
	}
	// Всегда 200: иначе Telegram будет бесконечно повторять один и тот же апдейт.
	io.WriteString(w, "ok")
}

// /setup?secret=...  — регистрирует вебхук и список команд. Можно передать &url=..., иначе берётся текущий хост.
func (b *Bot) serveSetup(w http.ResponseWriter, r *http.Request) {
	if !secretOK(r.URL.Query().Get("secret"), b.Cfg.TGSecret) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	hook := r.URL.Query().Get("url")
	if hook == "" {
		hook = "https://" + r.Host + "/tg"
	}
	if err := b.TG.SetWebhook(r.Context(), hook, b.Cfg.TGSecret); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	if err := b.TG.SetCommands(r.Context()); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	io.WriteString(w, "webhook set: "+hook)
}

// ---------- апдейты ----------

func (b *Bot) allowed(id int64) bool {
	return len(b.Cfg.Allowed) == 0 || b.Cfg.Allowed[id]
}

func (b *Bot) HandleUpdate(ctx context.Context, u Update) error {
	seen, err := b.S.SeenUpdate(ctx, u.UpdateID, b.Now())
	if err != nil {
		return err
	}
	if seen {
		return nil
	}
	switch {
	case u.CallbackQuery != nil:
		return b.handleCallback(ctx, u.CallbackQuery)
	case u.Message != nil:
		return b.handleMessage(ctx, u.Message)
	}
	return nil
}

func (b *Bot) handleMessage(ctx context.Context, m *Message) error {
	if m.Chat.Type != "private" {
		return nil
	}
	chatID := m.Chat.ID
	if !b.allowed(chatID) {
		_, err := b.TG.Send(ctx, chatID, "Это личный бот 🙂", nil)
		return err
	}
	name := ""
	if m.From != nil {
		name = m.From.FirstName
	}
	user, err := b.S.EnsureUser(ctx, chatID, name, b.Now())
	if err != nil {
		return err
	}

	text := strings.TrimSpace(m.Text)
	heard := ""
	if v := firstVoice(m); v != nil {
		if v.Duration > 30 || v.FileSize > 1<<20 {
			_, err := b.TG.Send(ctx, chatID, "🎙 Пока понимаю голосовые до 30 секунд. Разбей на несколько коротких, пожалуйста 🙏", nil)
			return err
		}
		b.TG.Typing(ctx, chatID)
		audio, err := b.TG.Download(ctx, v.FileID)
		if err == nil {
			text, err = b.STT.Recognize(ctx, audio)
		}
		if err != nil {
			log.Printf("voice: %v", err)
			_, err = b.TG.Send(ctx, chatID, "😕 Не получилось распознать голосовое. Попробуй ещё раз или напиши текстом.", nil)
			return err
		}
		if text == "" {
			_, err := b.TG.Send(ctx, chatID, "🎙 Ничего не расслышал. Попробуй ещё раз?", nil)
			return err
		}
		heard = text
	}
	if text == "" {
		return nil
	}
	if strings.HasPrefix(text, "/") {
		return b.handleCommand(ctx, user, text)
	}
	return b.handleNatural(ctx, user, text, heard)
}

func firstVoice(m *Message) *Voice {
	if m.Voice != nil {
		return m.Voice
	}
	if m.Audio != nil && strings.Contains(m.Audio.MimeType, "ogg") {
		return m.Audio
	}
	return nil
}

const helpText = `Привет! Я помогаю не забывать 🧠

<b>Просто напиши или надиктуй голосовым</b>, как другу:
• «завтра в 3 к зубному, ехать минут 40»
• «каждый день в 9 утра таблетки»
• «в среду сдать отчёт, и молоко кончилось»
• «перенеси зубного на четверг»
• «что у меня на неделе?»

Я сам разложу всё по полочкам и напомню заранее: когда пора собираться, когда выходить. Если не отреагируешь — напомню ещё раз, и ещё 🙂

<b>Команды:</b>
/today — что сегодня
/tomorrow — что завтра
/week — неделя вперёд
/inbox — дела без даты
/ideas — идеи
/shop — покупки
/tz +3 — часовой пояс (сейчас по умолчанию Москва)`

func (b *Bot) handleCommand(ctx context.Context, user UserRow, text string) error {
	cmd, arg, _ := strings.Cut(text, " ")
	cmd, _, _ = strings.Cut(cmd, "@")
	loc := user.Loc()
	day := startOfDay(b.Now(), loc)
	var out string
	switch cmd {
	case "/start", "/help":
		out = helpText
	case "/today":
		out = b.agenda(ctx, user, day, day.AddDate(0, 0, 1), "Сегодня")
	case "/tomorrow":
		out = b.agenda(ctx, user, day.AddDate(0, 0, 1), day.AddDate(0, 0, 2), "Завтра")
	case "/week":
		out = b.agenda(ctx, user, day, day.AddDate(0, 0, 7), "Неделя")
	case "/inbox":
		out = b.inbox(ctx, user, "task")
	case "/ideas":
		out = b.inbox(ctx, user, "idea")
	case "/shop":
		out = b.inbox(ctx, user, "shopping")
	case "/tz":
		off, ok := parseTZ(arg)
		if !ok {
			out = "Напиши смещение от UTC, например <code>/tz +3</code> (Москва) или <code>/tz +5</code> (Екатеринбург)."
			break
		}
		if err := b.S.SetTZ(ctx, user.ChatID, off); err != nil {
			return err
		}
		out = "Готово, часовой пояс " + tzString(off) + ". Сейчас у тебя " + b.Now().In(time.FixedZone("", off*60)).Format("15:04") + "."
	default:
		return b.handleNatural(ctx, user, strings.TrimPrefix(text, "/"), "")
	}
	_, err := b.TG.Send(ctx, user.ChatID, out, nil)
	return err
}

func parseTZ(s string) (int, bool) {
	s = strings.TrimSpace(strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(s)), "UTC"))
	if s == "" {
		return 0, false
	}
	h, m, _ := strings.Cut(s, ":")
	hours, err := strconv.Atoi(h)
	if err != nil || hours < -12 || hours > 14 {
		return 0, false
	}
	mins := 0
	if m != "" {
		if mins, err = strconv.Atoi(m); err != nil || mins < 0 || mins >= 60 {
			return 0, false
		}
	}
	if strings.HasPrefix(h, "-") {
		return hours*60 - mins, true
	}
	return hours*60 + mins, true
}

// ---------- свободный текст → действия ----------

// Ограничение длины сообщения: защищает бюджет и не даёт засунуть в промпт простыню текста.
const maxInputRunes = 1500

type created struct {
	it      Item
	shifted bool
}

func (b *Bot) handleNatural(ctx context.Context, user UserRow, text, heard string) error {
	chatID := user.ChatID
	now := b.Now()
	loc := user.Loc()
	if len([]rune(text)) > maxInputRunes {
		_, err := b.TG.Send(ctx, chatID, "📜 Слишком длинное сообщение. Разбей, пожалуйста, на несколько покороче 🙏", nil)
		return err
	}
	b.TG.Typing(ctx, chatID)

	upcoming, err := b.S.Upcoming(ctx, chatID, now, 40)
	if err != nil {
		return err
	}
	raw, err := b.LLM.Chat(ctx, BuildPrompt(now, user.TZOffset, upcoming), text, true, func(s string) error {
		_, err := ParseActions(s)
		return err
	})
	if err != nil {
		log.Printf("llm: %v", err)
		msg := "😕 Нейросеть сейчас не отвечает, ничего не сохранил. Попробуй ещё раз через минуту."
		if heard != "" {
			msg = "🎙 <i>" + esc(heard) + "</i>\n\n" + msg
		}
		_, err := b.TG.Send(ctx, chatID, msg, nil)
		return err
	}
	acts, _ := ParseActions(raw)
	if len(acts) > 15 {
		acts = acts[:15]
	}

	var parts []string
	var made []created
	var rems []Reminder
	for _, a := range acts {
		switch a.Op {
		case "create":
			it, shifted, ok := buildItem(a, chatID, text, loc, now)
			if !ok {
				continue
			}
			if err := b.S.CreateItem(ctx, &it, now); err != nil {
				return err
			}
			rems = append(rems, PlanReminders(it, loc, now)...)
			made = append(made, created{it, shifted})
		case "update":
			msg, rs, err := b.applyUpdate(ctx, a, chatID, loc, now)
			if err != nil {
				return err
			}
			rems = append(rems, rs...)
			parts = append(parts, msg)
		case "delete", "done":
			msg, err := b.applyStatus(ctx, a, chatID)
			if err != nil {
				return err
			}
			parts = append(parts, msg)
		case "list":
			from, err1 := ParseDate(a.From, loc)
			to, err2 := ParseDate(a.To, loc)
			if err1 != nil {
				from = startOfDay(now, loc)
			}
			if err2 != nil || to.Before(from) {
				to = from
			}
			parts = append(parts, b.agenda(ctx, user, from, to.AddDate(0, 0, 1), ""))
		case "inbox":
			parts = append(parts, b.inbox(ctx, user, a.Kind))
		case "reply":
			if a.Text != "" {
				parts = append(parts, esc(a.Text))
			}
		}
	}
	if err := b.S.AddReminders(ctx, rems); err != nil {
		return err
	}

	var sb strings.Builder
	if heard != "" {
		sb.WriteString("🎙 <i>" + esc(heard) + "</i>\n\n")
	}
	if len(made) > 0 {
		sb.WriteString("Записал:\n")
		for _, c := range made {
			sb.WriteString(itemCard(c.it, loc, now))
			if c.shifted {
				sb.WriteString("\n   <i>(это время уже прошло — поставил на следующий раз)</i>")
			}
			sb.WriteString("\n")
		}
	}
	for _, p := range parts {
		if sb.Len() > 0 {
			sb.WriteString("\n")
		}
		sb.WriteString(p + "\n")
	}
	if sb.Len() == 0 {
		sb.WriteString("🤔 Не понял, что сделать. Попробуй сказать иначе — например «завтра в 10 позвонить в банк».")
	}
	_, err = b.TG.Send(ctx, chatID, strings.TrimSpace(sb.String()), createdKeyboard(made))
	return err
}

var validTypes = map[string]bool{"event": true, "task": true, "idea": true, "shopping": true}
var validRec = map[string]bool{"daily": true, "weekly": true, "weekdays": true}

func buildItem(a Action, chatID int64, fallback string, loc *time.Location, now time.Time) (Item, bool, bool) {
	it := Item{ChatID: chatID, Type: strings.ToLower(a.Type), Status: "active"}
	if !validTypes[it.Type] {
		it.Type = "task"
	}
	if a.Title != nil {
		it.Title = strings.TrimSpace(*a.Title)
	}
	if it.Title == "" {
		it.Title = truncate(fallback, 60)
	}
	if it.Title == "" {
		return it, false, false
	}
	if a.Recurrence != nil && validRec[*a.Recurrence] {
		it.Recurrence = *a.Recurrence
	}
	it.DurationMin = cleanMinutes(a.DurationMin)
	it.TravelMin = cleanMinutes(a.TravelMin)
	shifted := false
	if a.Start != nil && it.Type != "idea" && it.Type != "shopping" {
		if t, dateOnly, err := ParseLocal(*a.Start, loc); err == nil {
			it.AllDay = dateOnly || (a.AllDay != nil && *a.AllDay)
			if it.AllDay {
				t = startOfDay(t, loc)
			}
			t, shifted = FixPast(t, it.AllDay, it.Recurrence, loc, now)
			t = t.UTC()
			it.Start = &t
		}
	}
	if it.Start == nil {
		it.Recurrence = ""
	}
	return it, shifted, true
}

func cleanMinutes(v *int) *int {
	if v == nil || *v <= 0 || *v > 24*60 {
		return nil
	}
	return v
}

func (b *Bot) applyUpdate(ctx context.Context, a Action, chatID int64, loc *time.Location, now time.Time) (string, []Reminder, error) {
	it, err := b.S.GetItem(ctx, chatID, a.ID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && it.Status != "active") {
		return "🤔 Не нашёл такую запись.", nil, nil
	}
	if err != nil {
		return "", nil, err
	}
	if a.Title != nil && strings.TrimSpace(*a.Title) != "" {
		it.Title = strings.TrimSpace(*a.Title)
	}
	if validTypes[a.Type] {
		it.Type = a.Type
	}
	if a.TravelMin != nil {
		it.TravelMin = cleanMinutes(a.TravelMin)
	}
	if a.DurationMin != nil {
		it.DurationMin = cleanMinutes(a.DurationMin)
	}
	if a.Recurrence != nil {
		it.Recurrence = ""
		if validRec[*a.Recurrence] {
			it.Recurrence = *a.Recurrence
		}
	}
	if a.Start != nil {
		if t, dateOnly, err := ParseLocal(*a.Start, loc); err == nil {
			it.AllDay = dateOnly || (a.AllDay != nil && *a.AllDay)
			if it.AllDay {
				t = startOfDay(t, loc)
			}
			t, _ = FixPast(t, it.AllDay, it.Recurrence, loc, now)
			t = t.UTC()
			it.Start = &t
		}
	}
	if err := b.S.UpdateItem(ctx, &it); err != nil {
		return "", nil, err
	}
	if err := b.S.CancelAll(ctx, it.ID); err != nil {
		return "", nil, err
	}
	return "✏️ Изменил:\n" + itemCard(it, loc, now), PlanReminders(it, loc, now), nil
}

func (b *Bot) applyStatus(ctx context.Context, a Action, chatID int64) (string, error) {
	it, err := b.S.GetItem(ctx, chatID, a.ID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && it.Status != "active") {
		return "🤔 Не нашёл такую запись.", nil
	}
	if err != nil {
		return "", err
	}
	if a.Op == "done" && it.Recurrence != "" && it.Start != nil {
		// У повторяющегося дела закрываем только текущий повтор.
		return "✅ Отметил: <b>" + esc(it.Title) + "</b>. Следующий раз напомню по расписанию.", b.S.CancelOccurrence(ctx, it.ID, it.Start.Unix())
	}
	status, msg := "deleted", "🗑 Удалил: <b>"+esc(it.Title)+"</b>"
	if a.Op == "done" {
		status, msg = "done", "✅ Отметил сделанным: <b>"+esc(it.Title)+"</b> 🎉"
	}
	if err := b.S.SetStatus(ctx, chatID, it.ID, status); err != nil {
		return "", err
	}
	return msg, b.S.CancelAll(ctx, it.ID)
}

func createdKeyboard(made []created) *Keyboard {
	switch {
	case len(made) == 1:
		it := made[0].it
		row := []Button{{Text: "❌ Отменить", CallbackData: fmt.Sprintf("x:%d", it.ID)}}
		if it.Type == "task" {
			row = append(row, Button{Text: "🪜 Разбить на шаги", CallbackData: fmt.Sprintf("b:%d", it.ID)})
		}
		return &Keyboard{InlineKeyboard: [][]Button{row}}
	case len(made) > 1:
		ids := make([]string, len(made))
		for i, c := range made {
			ids[i] = strconv.FormatInt(c.it.ID, 10)
		}
		data := "xa:" + strings.Join(ids, ",")
		if len(data) > 64 { // ограничение Telegram на callback_data
			return nil
		}
		return &Keyboard{InlineKeyboard: [][]Button{{{Text: "❌ Отменить всё", CallbackData: data}}}}
	}
	return nil
}

// ---------- кнопки ----------

func (b *Bot) handleCallback(ctx context.Context, q *CallbackQuery) error {
	if q.Message == nil || !b.allowed(q.Message.Chat.ID) {
		return b.TG.AnswerCallback(ctx, q.ID, "")
	}
	chatID, msgID := q.Message.Chat.ID, q.Message.MessageID
	user, err := b.S.User(ctx, chatID)
	if err != nil {
		return err
	}
	loc := user.Loc()
	now := b.Now()
	op, arg, _ := strings.Cut(q.Data, ":")
	orig := esc(q.Message.Text)

	switch op {
	case "x", "xa": // отменить созданное
		var titles []string
		for _, s := range strings.Split(arg, ",") {
			id, _ := strconv.ParseInt(s, 10, 64)
			it, err := b.S.GetItem(ctx, chatID, id)
			if err != nil {
				continue
			}
			if err := b.S.SetStatus(ctx, chatID, id, "deleted"); err != nil {
				return err
			}
			if err := b.S.CancelAll(ctx, id); err != nil {
				return err
			}
			titles = append(titles, esc(it.Title))
		}
		b.TG.AnswerCallback(ctx, q.ID, "Удалено")
		return b.TG.Edit(ctx, chatID, msgID, "🗑 Удалено: "+strings.Join(titles, ", "), nil)

	case "b": // разбить на шаги
		id, _ := strconv.ParseInt(arg, 10, 64)
		it, err := b.S.GetItem(ctx, chatID, id)
		if err != nil {
			return b.TG.AnswerCallback(ctx, q.ID, "Не нашёл задачу")
		}
		b.TG.AnswerCallback(ctx, q.ID, "Разбиваю на шаги…")
		b.TG.Typing(ctx, chatID)
		steps, err := b.LLM.Chat(ctx, breakdownPrompt, it.Title, false, nil)
		if err != nil {
			log.Printf("breakdown: %v", err)
			_, err = b.TG.Send(ctx, chatID, "😕 Нейросеть не ответила, попробуй ещё раз.", nil)
			return err
		}
		_, err = b.TG.Send(ctx, chatID, "🪜 <b>"+esc(it.Title)+"</b>\n\n"+esc(stripMarkdown(steps))+"\n\nНачни только с первого шага 💪", nil)
		return err

	case "d", "s10", "s60", "se": // ответ на напоминание
		id, _ := strconv.ParseInt(arg, 10, 64)
		r, err := b.S.GetReminder(ctx, chatID, id)
		if err != nil {
			return b.TG.AnswerCallback(ctx, q.ID, "Это напоминание уже неактуально")
		}
		it, err := b.S.GetItem(ctx, chatID, r.ItemID)
		if err != nil {
			return b.TG.AnswerCallback(ctx, q.ID, "Запись не найдена")
		}
		if err := b.S.CancelOccurrence(ctx, r.ItemID, r.OccAt); err != nil {
			return err
		}
		if op == "d" {
			if it.Recurrence == "" && it.Status == "active" {
				if err := b.S.SetStatus(ctx, chatID, it.ID, "done"); err != nil {
					return err
				}
			}
			b.TG.AnswerCallback(ctx, q.ID, "Молодец! 🎉")
			return b.TG.Edit(ctx, chatID, msgID, orig+"\n\n✅ <b>Сделано!</b>", nil)
		}
		var at time.Time
		switch op {
		case "s10":
			at = now.Add(10 * time.Minute)
		case "s60":
			at = now.Add(time.Hour)
		default:
			at = SnoozeEvening(now, loc)
		}
		if err := b.S.AddReminders(ctx, []Reminder{{ItemID: r.ItemID, ChatID: chatID, OccAt: r.OccAt, FireAt: at.Unix(), Kind: "start"}}); err != nil {
			return err
		}
		b.TG.AnswerCallback(ctx, q.ID, "Ок, напомню")
		return b.TG.Edit(ctx, chatID, msgID, orig+"\n\n⏰ Напомню "+fmtWhen(at, loc, now), nil)
	}
	return b.TG.AnswerCallback(ctx, q.ID, "")
}

// ---------- cron: напоминания и утренняя сводка ----------

func (b *Bot) RunCron(ctx context.Context) error {
	now := b.Now()
	due, err := b.S.Due(ctx, now, 25)
	if err != nil {
		return err
	}
	var sent []int64
	var next []Reminder
	for _, d := range due {
		sent = append(sent, d.ID)
		if d.Item.Status != "active" {
			continue
		}
		loc := time.FixedZone("", d.TZOffset*60)
		text, kb := reminderMessage(d, loc, now)
		if _, err := b.TG.Send(ctx, d.ChatID, text, kb); err != nil {
			log.Printf("reminder %d: %v", d.ID, err)
		}
		if nag, ok := NextNag(d.Reminder, now); ok {
			next = append(next, nag)
		}
		// Повторяющаяся запись: при первом основном напоминании планируем следующий раз.
		it := d.Item
		if (d.Kind == "start" || d.Kind == "leave") && d.Attempt == 0 && it.Recurrence != "" && it.Start != nil && it.Start.Unix() == d.OccAt {
			if t, ok := NextOccurrence(*it.Start, it.Recurrence, loc, now); ok {
				t = t.UTC()
				it.Start = &t
				if err := b.S.UpdateItem(ctx, &it); err != nil {
					return err
				}
				next = append(next, PlanReminders(it, loc, now)...)
			}
		}
	}
	if err := b.S.MarkSent(ctx, sent); err != nil {
		return err
	}
	if err := b.S.AddReminders(ctx, next); err != nil {
		return err
	}

	u := now.UTC()
	users, err := b.S.UsersForDigest(ctx, u.Hour()*60+u.Minute())
	if err != nil {
		return err
	}
	for i, user := range users {
		if i >= 15 {
			break // лимит подзапросов на один вызов
		}
		day := startOfDay(now, user.Loc())
		items, err := b.S.ItemsBetween(ctx, user.ChatID, day, day.AddDate(0, 0, 1))
		if err != nil || len(items) == 0 {
			continue
		}
		text := "☀️ <b>Доброе утро!</b> Вот что сегодня:\n\n" + agendaLines(items, user.Loc(), false) + "\nГлавное — начать с одного дела 💪"
		if _, err := b.TG.Send(ctx, user.ChatID, text, nil); err != nil {
			log.Printf("digest %d: %v", user.ChatID, err)
		}
	}
	if u.Minute() == 0 {
		return b.S.Cleanup(ctx, now)
	}
	return nil
}

func reminderMessage(d DueReminder, loc *time.Location, now time.Time) (string, *Keyboard) {
	it := d.Item
	title := "<b>" + esc(it.Title) + "</b>"
	at := ""
	if it.Start != nil && !it.AllDay {
		at = it.Start.In(loc).Format("15:04")
	}
	travel := 0
	if it.TravelMin != nil {
		travel = *it.TravelMin
	}
	var text string
	switch d.Kind {
	case "prep":
		if travel > 0 {
			text = fmt.Sprintf("🧳 Через %d минут выходить: %s в %s.\nЗакругляйся и собирайся.", prepLeadMin, title, at)
		} else {
			text = fmt.Sprintf("⏳ Через %d минут: %s.\nЗакругляйся с тем, что сейчас делаешь.", prepLeadMin, title)
		}
		return text, nil
	case "leave":
		text = fmt.Sprintf("🚶 <b>Пора выходить!</b>\n%s в %s, дорога ~%d мин.", title, at, travel)
	case "nag":
		if d.Attempt >= len(nagDelays) {
			text = "⏰ Последний раз напоминаю: " + title + "\nЕсли уже неактуально — просто удали."
		} else {
			text = "⏰ Напоминаю ещё раз: " + title
		}
	default:
		switch {
		case it.AllDay:
			text = "📌 Сегодня: " + title
		case it.Type == "event":
			text = "📅 Начинается: " + title
		default:
			text = "📌 Пора: " + title
		}
	}
	doneText := "✅ Сделал"
	if d.Kind == "leave" {
		doneText = "✅ Выхожу"
	}
	id := strconv.FormatInt(d.ID, 10)
	kb := &Keyboard{InlineKeyboard: [][]Button{
		{{Text: doneText, CallbackData: "d:" + id}},
		{{Text: "⏰ 10 мин", CallbackData: "s10:" + id}, {Text: "⏰ 1 час", CallbackData: "s60:" + id}, {Text: "🌙 Вечером", CallbackData: "se:" + id}},
	}}
	if d.Kind == "nag" && d.Attempt >= len(nagDelays) {
		kb.InlineKeyboard = append(kb.InlineKeyboard, []Button{{Text: "🗑 Удалить", CallbackData: fmt.Sprintf("x:%d", it.ID)}})
	}
	return text, kb
}

// ---------- форматирование ----------

var monthsGen = [...]string{"", "января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"}

var typeIcon = map[string]string{"event": "📅", "task": "📌", "idea": "💡", "shopping": "🛒"}

func esc(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

func truncate(s string, n int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= n {
		return string(r)
	}
	return string(r[:n]) + "…"
}

func stripMarkdown(s string) string {
	return strings.NewReplacer("**", "", "__", "", "`", "").Replace(s)
}

func startOfDay(t time.Time, loc *time.Location) time.Time {
	l := t.In(loc)
	return time.Date(l.Year(), l.Month(), l.Day(), 0, 0, 0, 0, loc)
}

func fmtDay(t time.Time, loc *time.Location, now time.Time) string {
	d := startOfDay(t, loc)
	today := startOfDay(now, loc)
	switch d.Sub(today) / (24 * time.Hour) {
	case 0:
		return "сегодня"
	case 1:
		return "завтра"
	}
	l := t.In(loc)
	return fmt.Sprintf("%s %d %s", weekdaysShort[l.Weekday()], l.Day(), monthsGen[l.Month()])
}

func fmtWhen(t time.Time, loc *time.Location, now time.Time) string {
	return fmtDay(t, loc, now) + " в " + t.In(loc).Format("15:04")
}

var recText = map[string]string{"daily": "каждый день", "weekdays": "по будням", "weekly": "каждую неделю"}

func itemCard(it Item, loc *time.Location, now time.Time) string {
	line := typeIcon[it.Type] + " <b>" + esc(it.Title) + "</b>"
	switch {
	case it.Type == "idea":
		return line + " — в идеи"
	case it.Type == "shopping":
		return line + " — в покупки"
	case it.Start == nil:
		return line + " — без даты\n   <i>скажи когда — поставлю напоминание</i>"
	case it.AllDay:
		line += "\n   " + fmtDay(*it.Start, loc, now) + ", напомню в " + fmt.Sprintf("%02d:00", allDayHour)
	default:
		line += "\n   " + fmtWhen(*it.Start, loc, now)
		if it.DurationMin != nil {
			line += fmt.Sprintf(" · %d мин", *it.DurationMin)
		}
		if it.TravelMin != nil {
			leave := it.Start.Add(-time.Duration(*it.TravelMin) * time.Minute)
			line += fmt.Sprintf("\n   🚶 выйти в %s (дорога %d мин)", leave.In(loc).Format("15:04"), *it.TravelMin)
		}
	}
	if r := recText[it.Recurrence]; r != "" {
		line += "\n   🔁 " + r
	}
	return line
}

func (b *Bot) agenda(ctx context.Context, user UserRow, from, to time.Time, title string) string {
	items, err := b.S.ItemsBetween(ctx, user.ChatID, from, to)
	if err != nil {
		log.Printf("agenda: %v", err)
		return "😕 Не получилось загрузить расписание."
	}
	if len(items) == 0 {
		return "🌿 Ничего не запланировано."
	}
	multi := to.Sub(from) > 24*time.Hour
	head := ""
	if title != "" {
		head = "<b>" + title + "</b>\n"
	}
	return head + agendaLines(items, user.Loc(), multi)
}

func agendaLines(items []Item, loc *time.Location, withDays bool) string {
	var sb strings.Builder
	lastDay := ""
	for _, it := range items {
		l := it.Start.In(loc)
		if withDays {
			day := fmt.Sprintf("%s, %d %s", weekdaysLong[l.Weekday()], l.Day(), monthsGen[l.Month()])
			if day != lastDay {
				if lastDay != "" {
					sb.WriteString("\n")
				}
				sb.WriteString("<b>" + day + "</b>\n")
				lastDay = day
			}
		}
		at := l.Format("15:04")
		if it.AllDay {
			at = "весь день"
		}
		sb.WriteString(at + "  " + typeIcon[it.Type] + " " + esc(it.Title))
		if it.TravelMin != nil && !it.AllDay {
			sb.WriteString(" <i>(выйти в " + it.Start.Add(-time.Duration(*it.TravelMin)*time.Minute).In(loc).Format("15:04") + ")</i>")
		}
		if it.Recurrence != "" {
			sb.WriteString(" 🔁")
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

func (b *Bot) inbox(ctx context.Context, user UserRow, kind string) string {
	if !validTypes[kind] || kind == "event" {
		kind = "task"
	}
	items, err := b.S.Inbox(ctx, user.ChatID, kind)
	if err != nil {
		log.Printf("inbox: %v", err)
		return "😕 Не получилось загрузить список."
	}
	head := map[string]string{"task": "📥 <b>Дела без даты</b>", "idea": "💡 <b>Идеи</b>", "shopping": "🛒 <b>Покупки</b>"}[kind]
	if len(items) == 0 {
		return head + "\nПусто 🌿"
	}
	var sb strings.Builder
	sb.WriteString(head + "\n")
	for _, it := range items {
		sb.WriteString("• " + esc(it.Title) + "\n")
	}
	return sb.String()
}
