package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

var weekdaysShort = [...]string{"вс", "пн", "вт", "ср", "чт", "пт", "сб"}
var weekdaysLong = [...]string{"воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"}

// Action — одно действие, которое нейросеть извлекла из сообщения.
type Action struct {
	Op          string  `json:"op"`
	ID          int64   `json:"id"`
	Type        string  `json:"type"`
	Title       *string `json:"title"`
	Start       *string `json:"start"`
	AllDay      *bool   `json:"all_day"`
	DurationMin *int    `json:"duration_min"`
	TravelMin   *int    `json:"travel_min"`
	Recurrence  *string `json:"recurrence"`
	From        string  `json:"from"`
	To          string  `json:"to"`
	Kind        string  `json:"kind"`
	Text        string  `json:"text"`
}

const promptRules = `Определи, что хочет пользователь, и верни ТОЛЬКО JSON вида {"actions":[...]}. Возможные действия:
- {"op":"create","type":"event|task|idea|shopping","title":"...","start":"YYYY-MM-DDTHH:MM" или null,"all_day":false,"duration_min":null,"travel_min":null,"recurrence":null}
  event — встреча, запись, событие в конкретное время; task — дело; idea — идея или мысль; shopping — покупка (каждый товар отдельным действием).
  recurrence: null, "daily", "weekdays" (по будням) или "weekly".
- {"op":"update","id":N, ...только изменённые поля из create}
- {"op":"delete","id":N}
- {"op":"done","id":N}
- {"op":"list","from":"YYYY-MM-DD","to":"YYYY-MM-DD"} — показать расписание за период (to включительно)
- {"op":"inbox","kind":"task|idea|shopping"} — показать дела без даты, идеи или покупки
- {"op":"reply","text":"..."} — если это вопрос, болтовня или непонятно что делать; отвечай коротко и по-доброму, на «ты».
Правила:
- Если длительность, время дороги или время не названы явно — null. Ничего не выдумывай.
- Время дороги («ехать 40 минут», «дорога полчаса») — это travel_min, а не длительность.
- Назван день без времени — start "YYYY-MM-DDT00:00" и "all_day":true.
- «через N минут/часов» считай от текущего времени.
- «утром» = 09:00, «днём» = 13:00, «вечером» = 19:00, если точнее не сказано.
- «в 3», «в 5» без уточнения — дневное время (15:00, 17:00), если по смыслу не ночь и не утро.
- Дату по дню недели бери СТРОГО из календаря ниже.
- Название — коротко и с заглавной буквы, без даты и времени.
- В одном сообщении может быть несколько дел — тогда несколько действий.
- Для update, delete и done бери id из списка записей. Если непонятно, о какой записи речь, — reply с уточняющим вопросом.
- Текст может быть расшифровкой голосового сообщения с ошибками — догадывайся по смыслу.`

// BuildPrompt собирает системный промпт: текущее время, календарь на 2 недели и записи пользователя.
func BuildPrompt(now time.Time, tzOffset int, items []Item) string {
	loc := time.FixedZone("", tzOffset*60)
	n := now.In(loc)
	var sb strings.Builder
	sb.WriteString("Ты — помощник-планировщик в Telegram для человека с СДВГ.\n")
	fmt.Fprintf(&sb, "Сейчас %s (%s). Часовой пояс пользователя: %s.\n\n", n.Format("2006-01-02 15:04"), weekdaysLong[n.Weekday()], tzString(tzOffset))
	sb.WriteString(promptRules)
	sb.WriteString("\n\nКалендарь:\n")
	day := time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, loc)
	for i := 0; i < 15; i++ {
		d := day.AddDate(0, 0, i)
		label := ""
		switch i {
		case 0:
			label = " (сегодня)"
		case 1:
			label = " (завтра)"
		}
		fmt.Fprintf(&sb, "%s — %s%s\n", d.Format("2006-01-02"), weekdaysShort[d.Weekday()], label)
	}
	sb.WriteString("\nЗаписи пользователя (id | тип | название | начало | повтор):\n")
	if len(items) == 0 {
		sb.WriteString("(пока нет)\n")
	}
	for _, it := range items {
		start := "без даты"
		if it.Start != nil {
			start = it.Start.In(loc).Format("2006-01-02 15:04")
			if it.AllDay {
				start = it.Start.In(loc).Format("2006-01-02") + " весь день"
			}
		}
		rec := it.Recurrence
		if rec == "" {
			rec = "-"
		}
		fmt.Fprintf(&sb, "%d | %s | %s | %s | %s\n", it.ID, it.Type, it.Title, start, rec)
	}
	return sb.String()
}

func tzString(off int) string {
	sign := "+"
	if off < 0 {
		sign = "-"
		off = -off
	}
	if off%60 == 0 {
		return fmt.Sprintf("UTC%s%d", sign, off/60)
	}
	return fmt.Sprintf("UTC%s%d:%02d", sign, off/60, off%60)
}

// ParseActions терпимо разбирает ответ модели: убирает ```-обёртку,
// принимает {"actions":[...]}, {"items":[...]} или просто массив.
func ParseActions(raw string) ([]Action, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "```json")
	s = strings.TrimPrefix(s, "```")
	s = strings.TrimSuffix(s, "```")
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "{["); i > 0 {
		s = s[i:]
	}
	var wrapped struct {
		Actions []Action `json:"actions"`
		Items   []Action `json:"items"`
	}
	if strings.HasPrefix(s, "[") {
		if err := json.Unmarshal([]byte(s), &wrapped.Actions); err != nil {
			return nil, err
		}
	} else if err := json.Unmarshal([]byte(s), &wrapped); err != nil {
		return nil, err
	}
	acts := append(wrapped.Actions, wrapped.Items...)
	if len(acts) == 0 {
		return nil, errors.New("no actions")
	}
	for i := range acts {
		if acts[i].Op == "" {
			acts[i].Op = "create"
		}
		acts[i].Op = strings.ToLower(acts[i].Op)
	}
	return acts, nil
}

// ParseLocal разбирает дату/время от модели в часовом поясе пользователя.
// Возвращает время и признак «только дата».
func ParseLocal(s string, loc *time.Location) (time.Time, bool, error) {
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), "|null"))
	if s == "" || s == "null" {
		return time.Time{}, false, errors.New("empty")
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, false, nil
	}
	for _, f := range []string{"2006-01-02T15:04", "2006-01-02 15:04", "2006-01-02T15:04:05", "2006-01-02 15:04:05"} {
		if t, err := time.ParseInLocation(f, s, loc); err == nil {
			return t, false, nil
		}
	}
	if t, err := time.ParseInLocation("2006-01-02", s, loc); err == nil {
		return t, true, nil
	}
	return time.Time{}, false, fmt.Errorf("bad date %q", s)
}

// ParseDate разбирает "YYYY-MM-DD" в полночь по времени пользователя.
func ParseDate(s string, loc *time.Location) (time.Time, error) {
	s = strings.TrimSpace(s)
	if len(s) > 10 {
		s = s[:10]
	}
	return time.ParseInLocation("2006-01-02", s, loc)
}

const breakdownPrompt = `Ты помощник для людей с СДВГ. Разбей задачу на 5–7 очень маленьких конкретных шагов.
Первый шаг — на 2 минуты, такой лёгкий, что его невозможно не начать. Каждый шаг — одно физическое действие.
Последний шаг — разрешение остановиться и похвалить себя.
Только нумерованный список, без вступления и пояснений.`
